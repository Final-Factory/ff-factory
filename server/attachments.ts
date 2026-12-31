import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { redactFileText } from './scrubSecrets.ts';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ATTACHMENT_ID, CHUNK_BYTES, INBOX_DIR, MAX_ATTACHMENTS, MAX_CHUNK_BYTES, attachmentKind, attachmentName, fmtBytes, inboxName, PLAYER_KIND, PLAYER_MAX_BYTES, PLAYER_RETENTION_DAYS, playerAttachmentOf } from '../shared/attachments.ts';
import type { AttachmentRef, AttachmentSettings, DeliveredAttachment } from '../shared/types.ts';
import { dataRecoveries, isObject, readJsonDurable, type Check } from './durable.ts';
import { removedWords } from './mediaRetention.ts';
import { fileWrites } from './writeLane.ts';
import { isLink, isLinkAsync } from './fsLink.ts';

/** config attachments (docs/attachments.md). */
export interface AttachmentConfig {
  /** The largest file a person may attach, in MB. Default 200 (big saves, such as the battleship save, exist). */
  maxMB: number;
  /** A file nobody has sent on for this many days is deleted, with its copy in the store. Default 30. */
  retentionDays: number;
  /**
   * w3558: the most files in one message, and passed by id in one tool call (the tools' maxItems and resolve's check).
   * Default MAX_ATTACHMENTS (25), from 1 to 100.
   */
  maxPerMessage: number;
}

export const ATTACHMENT_DEFAULTS: AttachmentConfig = { maxMB: 200, retentionDays: 30, maxPerMessage: MAX_ATTACHMENTS };

/** The page's view of config attachments. */
export function attachmentSettings(c: Partial<AttachmentConfig> | undefined): AttachmentSettings {
  const a = { ...ATTACHMENT_DEFAULTS, ...c };
  return { maxBytes: Math.round(a.maxMB * 1024 * 1024), retentionDays: a.retentionDays, maxPerMessage: a.maxPerMessage };
}

/** A stored attachment: what agents and the page see, and who sent it when. */
export interface AttachmentRecord extends AttachmentRef {
  /** The login that uploaded it; for a file an agent published, the person that agent works for. */
  uploadedBy?: string;
  /**
   * Who sent the bytes when it was not a person in the page (docs/attachments.md, "Agents' files"): the agent and where
   * it runs, e.g. `"Fix belts" (3f2a… on lothdesktop/pr-fix)`, or the review folder and the orchestrator that took it.
   */
  source?: string;
  /** w2417: the worker session that published it (publish_attachment), so a request's report can list its files. */
  session?: string;
  createdAt: string;
  /** Uploaded, sent with a message or handed to an agent: retention counts from the last of these. */
  lastUsedAt: string;
}

/** What is left of an attachment the retention removed (w11647). */
export interface ExpiredAttachment {
  name: string;
  size: number;
  at: string;
  days: number;
  /** Its content, for the copies on the computers (w11680). */
  sha256?: string;
}

/** The worker session that published it: its own field, or what an older record's source says. */
export const sourceSession = (r: Pick<AttachmentRecord, 'session' | 'source'>): string | undefined => r.session || r.source?.match(/^worker\b.*\(([^\s()]+)/)?.[1];

/** An upload in progress: its file grows in partial/ until it has `size` bytes. */
interface PartialMeta {
  uploadId: string;
  name: string;
  size: number;
  uploadedBy?: string;
  source?: string;
  session?: string;
  /** A machine's upload (publish_attachment): only that machine's token may send its chunks. */
  machineId?: string;
  /** The SHA-256 the sender announced: the finished file must match it, or it is dropped. */
  sha256?: string;
  /** w10944: the finished record is marked publishedPlayer (UploadOrigin.publishedPlayer). */
  publishedPlayer?: true;
  createdAt: string;
}

/** Who and what an upload is for, beyond its name and size. */
export interface UploadOrigin {
  uploadedBy?: string;
  source?: string;
  /** w2417: the worker session publishing it (publish_attachment). */
  session?: string;
  /** Bind the upload to this machine: its chunks come over PUT /machine/attachments/uploads/<id> with its token. */
  machineId?: string;
  /** The SHA-256 the sender computed; checked when the last byte arrives. */
  sha256?: unknown;
  /**
   * w10944: the cache entry (`<sha>-<os>`) a machine's daemon says it packed. Set by uploadForMachine alone: no route a
   * person, FFBox or an orchestrator uploads by passes it, and begin takes it only with machineId and the entry's own name.
   */
  publishedPlayer?: unknown;
}

/** A refusal with the HTTP status it maps to; `received` tells a client where to resume. */
export class AttachmentError extends Error {
  readonly status: number;
  readonly received?: number;
  constructor(status: number, message: string, received?: number) {
    super(message);
    this.status = status;
    this.received = received;
  }
}

/** An upload left unfinished this long is deleted (the page resumes within a session, not a day later). */
const PARTIAL_MAX_AGE_MS = 24 * 60 * 60_000;
/** A machine may fetch an attachment for this long after the portal handed it one. */
const GRANT_MS = 6 * 60 * 60_000;
const UPLOAD_ID = /^[a-f0-9]{32}$/;
export const SHA256 = /^[a-f0-9]{64}$/;

/**
 * w11564: attachments another process left for this store (server/h4Files.ts): import/<name>/ with the files under their
 * SHA-256 and IMPORT_LIST. The folder appears whole; one that starts with a dot is still being made.
 */
export const IMPORT_DIR = 'import';
export const IMPORT_LIST = 'records.json';
export interface AttachmentImport {
  records?: AttachmentRecord[];
  /** Records an earlier import brought, to drop again. */
  forget?: string[];
}

const checkIndex: Check = (v) => (isObject(v) && Array.isArray(v.records) && v.records.every((r) => isObject(r) && typeof r.id === 'string' && typeof r.sha256 === 'string') ? undefined : 'not an attachment index');

/**
 * The attachment store (docs/attachments.md): `<dataDir>/attachments/`, with `blobs/<sha256[0..2]>/<sha256>` (one copy
 * per content, whatever its names), `partial/` (uploads in progress) and `index.json` (the records). Files are written
 * and read as bytes only: nothing here, or anywhere in the server, opens, unpacks or runs them.
 */
export class AttachmentStore {
  readonly root: string;
  private readonly blobDir: string;
  private readonly partialDir: string;
  private readonly indexFile: string;
  private readonly records = new Map<string, AttachmentRecord>();
  /** Uploads with a chunk being written: one writer per upload. */
  private readonly writing = new Set<string>();
  /** Imports whose records are in memory while index.json is written. */
  private readonly importing = new Set<string>();
  private importChain: Promise<unknown> = Promise.resolve();
  /** Records an import drops, until index.json is saved without them: no prune takes their files, and a failed save puts them back. */
  private dropping: AttachmentRecord[] = [];
  /** Per machine, the attachments it may fetch and until when (machines fetch only what they were handed). */
  private readonly grants = new Map<string, Map<string, number>>();
  /** w11377: attachment ids temporarily pinned while an in-flight clean-up delete relies on them (prune skips them). */
  private readonly pinned = new Map<string, number>();
  private readonly config: () => Partial<AttachmentConfig> | undefined;
  private readonly now: () => number;
  /** Attachment ids something still holds whatever their age (w2541: the ones a report names); retention keeps them. */
  keep: () => Iterable<string> = () => [];
  /** w11647: what the retention removed, by id: its name and date, shown in the file's place. */
  private readonly expired: Record<string, ExpiredAttachment>;
  private readonly expiredFile: string;
  /** w11647: files a damaged or missing index.json no longer names. They stay; 'all' when which they are cannot be read. */
  private readonly unlisted: ReadonlySet<string> | 'all';
  private readonly unlistedFile: string;

  constructor(dataDir: string, config: () => Partial<AttachmentConfig> | undefined = () => undefined, now: () => number = Date.now) {
    this.root = path.join(dataDir, 'attachments');
    this.blobDir = path.join(this.root, 'blobs');
    this.partialDir = path.join(this.root, 'partial');
    this.indexFile = path.join(this.root, 'index.json');
    this.config = config;
    this.now = now;
    fs.mkdirSync(this.blobDir, { recursive: true });
    fs.mkdirSync(this.partialDir, { recursive: true });
    const recovered = dataRecoveries.length;
    const saved = readJsonDurable<{ records: AttachmentRecord[] }>(this.indexFile, { check: checkIndex });
    for (const r of saved?.records ?? []) this.records.set(r.id, r);
    this.unlistedFile = path.join(this.root, 'unlisted.json');
    this.unlisted = this.keepUnlisted(!saved || dataRecoveries.slice(recovered).some((r) => r.file === this.indexFile));
    this.expiredFile = path.join(this.root, 'removed.json');
    this.expired = readJsonDurable<Record<string, ExpiredAttachment>>(this.expiredFile) ?? {};
    void this.takeImports();
  }

  /**
   * w11564: take in what import/ holds. A record this store has stays as it is; one whose file is not there whole is left
   * out. Records are placed in memory synchronously right after each blob rename (before any await), so a prune never sees a
   * file without its record; the folder goes once index.json names them on disk.
   * w11874: directory listing, link checks, manifest reads, and blob stats/moves run via fs.promises off the event loop,
   * serialized via importChain so overlapping passes never race on the same import folder.
   */
  takeImports(): Promise<{ added: number; forgotten: number }> {
    const run = this.importChain.then(() => this.takeImportsOnce());
    this.importChain = run.catch(() => {});
    return run;
  }

  private async takeImportsOnce(): Promise<{ added: number; forgotten: number }> {
    const dir = path.join(this.root, IMPORT_DIR);
    const done: string[] = [];
    let added = 0;
    const dropped: AttachmentRecord[] = [];
    const claimed: string[] = [];
    try {
      for (const name of (await safeListAsync(dir)).sort()) {
        if (name.startsWith('.') || this.importing.has(name)) continue;
        this.importing.add(name);
        claimed.push(name);
        const from = path.join(dir, name);
        if (await isLinkAsync(from)) continue;
        const before = dropped.length;
        try {
          const list = JSON.parse(await fs.promises.readFile(path.join(from, IMPORT_LIST), 'utf8')) as AttachmentImport;
          for (const id of list.forget ?? []) {
            const r = this.records.get(id);
            if (!r) continue;
            this.records.delete(id);
            dropped.push(r);
            this.dropping.push(r);
          }
          for (const r of list.records ?? []) {
            if (!ATTACHMENT_ID.test(r.id) || !SHA256.test(r.sha256)) continue;
            const whole = async (f: string) => {
              const st = await fs.promises.lstat(f).catch(() => undefined);
              return !!st?.isFile() && st.size === r.size;
            };
            const blob = this.blobPath(r.sha256);
            let hasBlob = await whole(blob);
            if (!hasBlob && (await whole(path.join(from, r.sha256)))) {
              await fs.promises.mkdir(path.dirname(blob), { recursive: true });
              await fs.promises.rename(path.join(from, r.sha256), blob);
              hasBlob = true;
            }
            if (this.records.has(r.id)) continue;
            if (!hasBlob) {
              console.warn(`attachments: import ${name}: ${r.id} has no whole file; left out`);
              continue;
            }
            this.records.set(r.id, r);
            added++;
          }
          done.push(name);
        } catch (e) {
          const rolledBack = dropped.splice(before);
          for (const r of rolledBack) this.records.set(r.id, r);
          if (rolledBack.length) this.dropping = this.dropping.filter((r) => !rolledBack.includes(r));
          console.warn(`attachments: import ${name} could not be taken in: ${(e as Error).message}`);
        }
      }
      const forgotten = dropped.length;
      if (!done.length) return { added, forgotten };
      try {
        await this.writeIndex();
        for (const name of done) await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
        console.log(`attachments: import: ${added} record(s) added, ${forgotten} dropped`);
      } catch (e) {
        // Else a later save would drop them after whoever asked had given up. The folder is still there: the next look tries again.
        for (const r of dropped) if (!this.records.has(r.id)) this.records.set(r.id, r);
        console.warn(`attachments: import: could not save index: ${(e as Error).message}`);
      }
      return { added, forgotten };
    } finally {
      if (dropped.length) this.dropping = this.dropping.filter((r) => !dropped.includes(r));
      for (const name of claimed) this.importing.delete(name);
    }
  }

  get settings(): AttachmentSettings {
    return attachmentSettings(this.config());
  }

  // ---------------------------------------------------------------- uploading

  /** Start an upload of `size` bytes named `name`. Refused past the size cap. */
  begin(input: { name: unknown; size: unknown } & UploadOrigin): { uploadId: string; name: string; size: number; received: number; chunkBytes: number } {
    const size = Number(input.size);
    if (!Number.isSafeInteger(size) || size <= 0) throw new AttachmentError(400, 'size: the file is empty, or its size is not a whole number of bytes');
    const sha256 = input.sha256 === undefined ? undefined : String(input.sha256).toLowerCase();
    if (sha256 !== undefined && !SHA256.test(sha256)) throw new AttachmentError(400, 'sha256: 64 hex digits');
    const name = attachmentName(input.name);
    // w4613: a game player a machine's daemon packed from its player cache has its own cap; a person's file never does.
    const player = !!input.machineId && !!playerAttachmentOf(name);
    const max = player ? PLAYER_MAX_BYTES : this.settings.maxBytes;
    if (size > max) throw new AttachmentError(413, `the file is ${fmtBytes(size)}; the limit is ${fmtBytes(max)} (${player ? 'a packed game player, PLAYER_MAX_BYTES' : 'config attachments.maxMB'})`);
    if (input.publishedPlayer !== undefined && (!input.machineId || playerAttachmentOf(name)?.key !== input.publishedPlayer)) {
      throw new AttachmentError(400, `player: ${name} is not the packed player a machine's daemon says it is`);
    }
    const uploadId = randomBytes(16).toString('hex');
    const meta: PartialMeta = {
      uploadId,
      name,
      size,
      ...(input.uploadedBy ? { uploadedBy: input.uploadedBy } : {}),
      ...(input.source ? { source: input.source } : {}),
      ...(input.session ? { session: input.session } : {}),
      ...(input.machineId ? { machineId: input.machineId } : {}),
      ...(sha256 ? { sha256 } : {}),
      ...(input.publishedPlayer !== undefined ? { publishedPlayer: true as const } : {}),
      createdAt: new Date(this.now()).toISOString(),
    };
    fs.writeFileSync(this.partialPath(uploadId), '');
    fs.writeFileSync(this.metaPath(uploadId), JSON.stringify(meta));
    return { uploadId, name, size, received: 0, chunkBytes: CHUNK_BYTES };
  }

  /** A machine's upload (begin with machineId): 404 for any other machine, or an upload a person started in the page. */
  machineUpload(machineId: string, uploadId: string): void {
    if (this.meta(uploadId).machineId !== machineId) throw new AttachmentError(404, 'no such upload for this machine (finished, or left for a day and deleted: publish again)');
  }

  /** How far an upload got: where a client resumes after a dropped connection. */
  status(uploadId: string): { uploadId: string; name: string; size: number; received: number } {
    const meta = this.meta(uploadId);
    return { uploadId, name: meta.name, size: meta.size, received: this.received(uploadId) };
  }

  /**
   * Append one chunk at `offset`, which must be where the upload stands (else 409, with `received` to resume from).
   * A chunk cut off part way keeps what arrived: the next status says where to go on. The last chunk finishes the
   * upload: its SHA-256 is computed, the bytes move into the store (or go, when that content is there already) and the
   * record is made.
   */
  async append(uploadId: string, offset: number, body: AsyncIterable<Buffer> | NodeJS.ReadableStream, maxChunk = MAX_CHUNK_BYTES, declared?: number): Promise<{ received: number; size: number; attachment?: AttachmentRecord }> {
    const meta = this.meta(uploadId);
    if (this.writing.has(uploadId)) throw new AttachmentError(409, 'another chunk of this upload is being written', this.received(uploadId));
    const start = this.received(uploadId);
    if (!Number.isSafeInteger(offset) || offset !== start) throw new AttachmentError(409, `offset ${offset} is not where the upload stands`, start);
    if (start >= meta.size) throw new AttachmentError(409, 'the upload is already complete', start);
    const limit = Math.min(maxChunk, meta.size - start);
    // A chunk that says it is too big (Content-Length) is refused before a byte is read, so the client hears why.
    if (declared !== undefined && Number.isFinite(declared) && declared > limit) {
      throw new AttachmentError(declared > maxChunk ? 413 : 400, declared > maxChunk ? `a chunk is at most ${fmtBytes(maxChunk)}` : `more bytes than the ${meta.size} announced`, start);
    }
    this.writing.add(uploadId);
    const file = this.partialPath(uploadId);
    let written = 0;
    let refused: AttachmentError | undefined;
    try {
      const guard = new Transform({
        transform(chunk: Buffer, _enc, done) {
          written += chunk.length;
          if (written > limit) {
            refused = new AttachmentError(written > maxChunk ? 413 : 400, written > maxChunk ? `a chunk is at most ${fmtBytes(maxChunk)}` : `more bytes than the ${meta.size} announced`, start);
            return done(refused);
          }
          done(null, chunk);
        },
      });
      try {
        await pipeline(body as NodeJS.ReadableStream, guard, fs.createWriteStream(file, { flags: 'a' }));
      } catch (e) {
        if (refused) {
          // Nothing of a refused chunk is kept: the upload stands where it stood.
          fs.truncateSync(file, start);
          throw refused;
        }
        // The connection dropped part way: what arrived is kept, and the client resumes from status().
        throw new AttachmentError(400, `the chunk was cut off (${(e as Error).message})`, this.received(uploadId));
      }
    } finally {
      this.writing.delete(uploadId);
    }
    const received = this.received(uploadId);
    if (received < meta.size) return { received, size: meta.size };
    return { received, size: meta.size, attachment: await this.finish(meta) };
  }

  /**
   * Store a file of this computer as an attachment (publish_attachment from a host sandbox, attach_review_file): the
   * same path as an upload, so the same size cap, hashing and record. The caller decides which files may be read.
   */
  async addFile(file: string, origin: Pick<UploadOrigin, 'uploadedBy' | 'source' | 'session'> = {}): Promise<AttachmentRecord> {
    const st = await fs.promises.stat(file).catch(() => undefined);
    if (!st?.isFile()) throw new AttachmentError(404, `${file}: no such file`);
    const u = this.begin({ name: path.basename(file), size: st.size, ...origin });
    try {
      const r = await this.append(u.uploadId, 0, fs.createReadStream(file, { end: st.size - 1 }), st.size);
      if (!r.attachment) throw new AttachmentError(409, `${file} changed while it was read (${r.received} of ${st.size} bytes); try again`);
      return r.attachment;
    } catch (e) {
      try {
        this.cancel(u.uploadId);
      } catch {
        // finished, or already dropped
      }
      throw e;
    }
  }

  /** Drop an upload in progress (the person removed it from the composer). */
  cancel(uploadId: string) {
    this.meta(uploadId);
    fs.rmSync(this.partialPath(uploadId), { force: true });
    fs.rmSync(this.metaPath(uploadId), { force: true });
  }

  private async finish(meta: PartialMeta): Promise<AttachmentRecord> {
    const file = this.partialPath(meta.uploadId);
    const sha256 = await sha256File(file);
    if (meta.sha256 && sha256 !== meta.sha256) {
      this.cancel(meta.uploadId);
      throw new AttachmentError(422, `${meta.name} arrived damaged (sha256 ${sha256.slice(0, 12)}…, expected ${meta.sha256.slice(0, 12)}…); publish it again`);
    }
    // A text file (a log a worker publishes, a person's paste) is kept with its secrets masked (w1584): what is stored, sent
    // to a worker's Inbox and shown is the masked copy, under its own SHA-256.
    const { sha256: kept, size } = await redactTextFile(file, meta.name, sha256, meta.size);
    const blob = this.blobPath(kept);
    fs.mkdirSync(path.dirname(blob), { recursive: true });
    if (fs.existsSync(blob) && fs.statSync(blob).size === size) fs.rmSync(file, { force: true });
    else fs.renameSync(file, blob);
    fs.rmSync(this.metaPath(meta.uploadId), { force: true });
    const now = new Date(this.now()).toISOString();
    const { kind, mediaType } = meta.publishedPlayer ? PLAYER_KIND : attachmentKind(meta.name);
    const rec: AttachmentRecord = { id: this.newId(), name: meta.name, size, sha256: kept, kind, mediaType, ...(meta.uploadedBy ? { uploadedBy: meta.uploadedBy } : {}), ...(meta.source ? { source: meta.source } : {}), ...(meta.session ? { session: meta.session } : {}), ...(meta.publishedPlayer ? { publishedPlayer: true as const } : {}), createdAt: now, lastUsedAt: now };
    this.records.set(rec.id, rec);
    // Wait until index.json carries the new record on disk before returning its attachment id (w11383).
    await this.save();
    return rec;
  }

  // ---------------------------------------------------------------- reading

  get(id: string): AttachmentRecord | undefined {
    return this.records.get(String(id ?? '').trim().toLowerCase());
  }

  /** w11175: the timed runs whose results archive came from `machineId` and is stored here (timedRuns.ts names both in name and source). */
  timedResults(machineId: string): string[] {
    return [...this.records.values()].flatMap((r) => {
      const id = /^timed-(tr_[0-9a-z]+)\.tar\.gz$/i.exec(r.name)?.[1];
      return id && r.source === `timed run ${id} on ${machineId}` ? [id] : [];
    });
  }

  /** The newest record whose content has this SHA-256 (w3939: the lab fixtures' cache), or undefined. */
  bySha(sha256: string): AttachmentRecord | undefined {
    const sha = String(sha256 ?? '').toLowerCase();
    let best: AttachmentRecord | undefined;
    for (const r of this.records.values()) if (r.sha256 === sha && (!best || r.createdAt >= best.createdAt)) best = r;
    return best;
  }

  /**
   * w11838: the newest publishedPlayer record for cache entry `key` (`<40 hex sha>-<win|mac|linux>`) whose stored blob
   * exists on disk with that exact size, or undefined.
   */
  async publishedPlayerByKey(key: string): Promise<AttachmentRecord | undefined> {
    const name = `player-${key}.tar.gz`;
    if (!playerAttachmentOf(name)) return undefined;
    let best: AttachmentRecord | undefined;
    for (const r of this.records.values()) {
      if (!r.publishedPlayer || r.name !== name) continue;
      if (!best || r.createdAt >= best.createdAt) best = r;
    }
    if (!best) return undefined;
    try {
      const st = await fs.promises.stat(this.blobPath(best.sha256));
      return st.isFile() && st.size === best.size ? best : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * w11377: the newest non-player record whose content has this SHA-256 and size, AND whose stored blob exists on disk
   * with that exact size, or undefined. Packed game players expire sooner (PLAYER_RETENTION_DAYS), so they never count.
   */
  savedBySha(sha256: string, size: number): AttachmentRecord | undefined {
    const sha = String(sha256 ?? '').toLowerCase();
    if (!SHA256.test(sha) || !Number.isInteger(size) || size < 0) return undefined;
    let best: AttachmentRecord | undefined;
    for (const r of this.records.values()) {
      if (r.sha256 !== sha || r.size !== size) continue;
      if (r.publishedPlayer || playerAttachmentOf(r.name)) continue;
      if (!best || r.createdAt >= best.createdAt) best = r;
    }
    if (!best) return undefined;
    try {
      const st = fs.statSync(this.blobPath(sha), { throwIfNoEntry: false });
      return st?.isFile() && st.size === size ? best : undefined;
    } catch {
      return undefined;
    }
  }

  /** w11377: pin attachment ids against prune() while an in-flight delete relies on them; call the returned function in finally. */
  pin(ids: string[]): () => void {
    const uniq = [...new Set(ids)];
    for (const id of uniq) this.pinned.set(id, (this.pinned.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of uniq) {
        const n = (this.pinned.get(id) ?? 0) - 1;
        if (n <= 0) this.pinned.delete(id);
        else this.pinned.set(id, n);
      }
    };
  }

  /**
   * What these worker sessions published (w2417), oldest first: a record that names its session, or an older one whose
   * source names it (`worker "<title>" (<session id> ...)`, Agents.publisher before the session field).
   */
  publishedBy(sessionIds: Iterable<string>): AttachmentRecord[] {
    const ids = new Set([...sessionIds].map((x) => String(x).trim()).filter(Boolean));
    if (!ids.size) return [];
    return [...this.records.values()].filter((r) => ids.has(sourceSession(r) ?? '')).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * The attachments `ids` name, in order, without repeats; throws naming any it does not have, or past `max` of them
   * (config attachments.maxPerMessage, read at each call; Infinity for a request's own files, which go to its worker in
   * full, w3558).
   */
  resolve(ids: unknown, max = this.settings.maxPerMessage): AttachmentRecord[] {
    if (ids === undefined || ids === null) return [];
    if (!Array.isArray(ids)) throw new AttachmentError(400, 'attachments: a list of attachment ids, e.g. ["att_k2m9x0q7p3a1"]');
    const want = [...new Set(ids.map((x) => String(x ?? '').trim().toLowerCase()).filter(Boolean))];
    if (want.length > max) throw new AttachmentError(400, `attachments: at most ${max} at once (${want.length} given); pass the rest in another call`);
    return want.map((id) => {
      const r = ATTACHMENT_ID.test(id) ? this.records.get(id) : undefined;
      const gone = r ? undefined : this.expired[id];
      if (gone) throw new AttachmentError(410, `[attachment ${removedWords(gone.name, gone.at, gone.days)}]`);
      if (!r) throw new AttachmentError(404, `no attachment "${id}" (ids look like att_k2m9x0q7p3a1; a packed game player is deleted once no open pair run names it and it is unused for ${PLAYER_RETENTION_DAYS} days)`);
      return r;
    });
  }

  /** The stored file of a content hash. */
  blobPath(sha256: string): string {
    if (!SHA256.test(sha256)) throw new Error('not a SHA-256');
    return path.join(this.blobDir, sha256.slice(0, 2), sha256);
  }

  /** The stored file of an attachment (absolute), for an orchestrator to read and for downloads. */
  pathOf(ref: AttachmentRef): string {
    return path.resolve(this.blobPath(ref.sha256));
  }

  /** An attachment as an orchestrator gets it: the stored file. */
  stored(ref: AttachmentRef): DeliveredAttachment {
    return { ...publicRef(ref), path: this.pathOf(ref) };
  }

  /** They were sent on: retention counts from now. */
  touch(ids: string[]) {
    const now = new Date(this.now()).toISOString();
    let changed = false;
    for (const id of ids) {
      const r = this.records.get(id);
      if (r) {
        r.lastUsedAt = now;
        changed = true;
      }
    }
    if (changed) void this.save();
  }

  // ---------------------------------------------------------------- handing out

  /**
   * Copy an attachment into `<folder>/Inbox/<id>-<name>` (an agent's working folder) and return that path. The Inbox
   * gets a .gitignore of "*", so the copies never show in git. A copy already there with the right size is kept.
   */
  async copyInto(ref: AttachmentRef, folder: string): Promise<string> {
    const dest = await prepareInbox(folder, ref);
    const st = await fs.promises.stat(dest).catch(() => undefined);
    if (st?.size === ref.size) return dest;
    const part = `${dest}.part`;
    await fs.promises.copyFile(this.blobPath(ref.sha256), part);
    await fs.promises.rename(part, dest);
    this.touch([ref.id]);
    return dest;
  }

  /** Let a machine's daemon fetch these (GET /machine/attachments/<id>) for a while: it was handed them. */
  grant(machineId: string, ids: string[]) {
    const m = this.grants.get(machineId) ?? new Map<string, number>();
    const until = this.now() + GRANT_MS;
    for (const id of ids) m.set(id, until);
    this.grants.set(machineId, m);
    this.touch(ids);
  }

  /** Whether a machine was handed this attachment lately. */
  granted(machineId: string, id: string): boolean {
    const until = this.grants.get(machineId)?.get(id);
    return until !== undefined && until > this.now();
  }

  // ---------------------------------------------------------------- retention

  /**
   * Delete packed game players past their two days, then every stored file no record names, and uploads left unfinished for a day.
   * Returns what went.
   */
  prune(listed = this.listNow()): { records: number; blobs: number; partials: number } {
    const now = this.now();
    const records = this.pruneRecords(now);
    if (records) void this.save();
    return { records, ...this.pruneFiles(listed, now) };
  }

  /** w11647: only a packed game player goes by age here (PLAYER_RETENTION_DAYS); every other file is the one rule's (largeFiles.ts). */
  private pruneRecords(now: number): number {
    const days = this.settings.retentionDays;
    if (!(days > 0)) return 0;
    let records = 0;
    const kept = new Set(this.keep());
    for (const r of [...this.records.values()]) {
      if (!playerAttachmentOf(r.name) || kept.has(r.id) || this.pinned.has(r.id)) continue;
      if (now - Date.parse(r.lastUsedAt) <= Math.min(days, PLAYER_RETENTION_DAYS) * 86_400_000) continue;
      this.records.delete(r.id);
      records++;
    }
    return records;
  }

  /** Every record, for the retention (largeFiles.ts). */
  all(): AttachmentRecord[] {
    return [...this.records.values()];
  }

  /** What the retention rule removed under this id: its name, size and when. */
  removedByRule(id: string): Readonly<ExpiredAttachment> | undefined {
    return Object.hasOwn(this.expired, id) ? this.expired[id] : undefined;
  }

  isPinned(id: string): boolean {
    return this.pinned.has(id);
  }

  /**
   * w11647: one stored file and every record of it, when all of them may go as they are now. Its name and date are on disk before the
   * records go, and the records before the file. Without `gone` no words are left: the other portal has the file, it is not gone.
   * False, and nothing changed, when one is kept.
   */
  async expire(ids: string[], due: (records: AttachmentRecord[]) => boolean, gone?: { at: string; days: number }): Promise<boolean> {
    const sha = this.records.get(ids[0])?.sha256;
    const mine = () => this.all().filter((r) => r.sha256 === sha);
    const may = () => {
      const now = mine();
      return now.length > 0 && now.every((r) => ids.includes(r.id) && !this.pinned.has(r.id)) && due(now);
    };
    if (!sha || !may()) return false;
    if (gone) for (const r of mine()) this.expired[r.id] = { name: r.name, size: r.size, at: gone.at, days: gone.days, sha256: r.sha256 };
    const undo = async () => {
      if (!gone) return;
      for (const id of ids) delete this.expired[id];
      await fileWrites.writeJson(this.expiredFile, this.expired);
    };
    if (gone) await fileWrites.writeJson(this.expiredFile, this.expired);
    if (!may()) {
      await undo();
      return false;
    }
    const records = mine();
    for (const r of records) this.records.delete(r.id);
    try {
      await this.writeIndex();
    } catch (e) {
      for (const r of records) if (!this.records.has(r.id)) this.records.set(r.id, r);
      await undo().catch(() => undefined);
      throw e;
    }
    // The same content may have come in again meanwhile: then its file stays.
    // sync-ok: an upload of the same content between this look and the removal would lose its file
    if (!mine().length) fs.rmSync(this.blobPath(sha), { force: true });
    return true;
  }

  private pruneFiles(listed: Listed, now: number): { blobs: number; partials: number } {
    const wanted = new Set([...this.records.values(), ...this.dropping].map((r) => r.sha256));
    let blobs = 0;
    for (const [sub, names] of listed.blobs) {
      const dir = path.join(this.blobDir, sub);
      for (const f of names) {
        if (this.unlisted === 'all' || this.unlisted.has(f) || (SHA256.test(f) && wanted.has(f))) continue;
        fs.rmSync(path.join(dir, f), { force: true });
        blobs++;
      }
    }
    let partials = 0;
    for (const f of listed.partials) {
      const p = path.join(this.partialDir, f);
      const id = f.replace(/\.json$/, '');
      if (this.writing.has(id)) continue;
      const age = now - (fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? now);
      if (age > PARTIAL_MAX_AGE_MS) {
        fs.rmSync(p, { force: true });
        if (!f.endsWith('.json')) partials++;
      }
    }
    for (const [m, g] of this.grants) {
      for (const [id, until] of g) if (until <= now) g.delete(id);
      if (!g.size) this.grants.delete(m);
    }
    return { blobs, partials };
  }

  /**
   * w11647: an index.json that came back from an older version, or is gone, does not name every file it did, and a file without a
   * record is deleted at the next prune. Those there when it happened are written down and kept: a person deletes unlisted.json
   * once they are looked at.
   */
  private keepUnlisted(lost: boolean): ReadonlySet<string> | 'all' {
    try {
      // sync-ok: start-up, and nothing may be pruned before it is read
      const had = fs.existsSync(this.unlistedFile) ? (JSON.parse(fs.readFileSync(this.unlistedFile, 'utf8')) as string[]) : [];
      if (!Array.isArray(had)) throw new Error('not a list');
      if (!lost) return new Set(had);
      const wanted = new Set([...this.records.values()].map((r) => r.sha256));
      const now = this.listNow().blobs.flatMap(([, names]) => names).filter((f) => SHA256.test(f) && !wanted.has(f));
      const all = [...new Set([...had, ...now])];
      if (all.length > had.length) {
        console.warn(`attachments: index.json was lost or restored: ${now.length} stored file(s) it does not name are kept (${this.unlistedFile})`);
        // sync-ok: start-up, as above
        fs.writeFileSync(this.unlistedFile, JSON.stringify(all));
      }
      return new Set(all);
    } catch (e) {
      console.warn(`attachments: no stored file is cleaned up: ${this.unlistedFile}: ${(e as Error).message}`);
      return 'all';
    }
  }

  private listNow(): Listed {
    return { blobs: safeList(this.blobDir).map((sub) => [sub, safeList(path.join(this.blobDir, sub))]), partials: safeList(this.partialDir) };
  }

  /** prune, with its folders listed off the event loop (w11167): what goes is still judged here, against the records of now. */
  async pruneSoon(): Promise<ReturnType<AttachmentStore['prune']>> {
    const names = (dir: string) => fs.promises.readdir(dir).catch((): string[] => []);
    const blobs: Listed['blobs'] = [];
    for (const sub of await names(this.blobDir)) blobs.push([sub, await names(path.join(this.blobDir, sub))]);
    const listed: Listed = { blobs, partials: await names(this.partialDir) };
    const now = this.now();
    const records = this.pruneRecords(now);
    // Wait until index.json drops expired records on disk before deleting unreferenced blobs (w11383).
    if (records) await this.save();
    return { records, ...this.pruneFiles(listed, now) };
  }

  /** Drop these records now (w1946: a timed run's pieces after a few days unused); their files go at the next prune. */
  forget(ids: string[]) {
    let gone = 0;
    for (const id of ids) if (this.records.delete(id)) gone++;
    if (gone) void this.save();
  }

  /** Everything stored: the count and the bytes on disk (system_status). */
  usage(): { files: number; bytes: number } {
    const shas = new Map([...this.records.values()].map((r) => [r.sha256, r.size]));
    return { files: this.records.size, bytes: [...shas.values()].reduce((a, b) => a + b, 0) };
  }

  // ---------------------------------------------------------------- internals

  private newId(): string {
    const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (;;) {
      const id = `att_${Array.from({ length: 12 }, () => abc[randomInt(abc.length)]).join('')}`;
      if (!this.records.has(id)) return id;
    }
  }

  private meta(uploadId: string): PartialMeta {
    if (!UPLOAD_ID.test(String(uploadId))) throw new AttachmentError(404, 'no such upload');
    try {
      return JSON.parse(fs.readFileSync(this.metaPath(uploadId), 'utf8')) as PartialMeta;
    } catch {
      throw new AttachmentError(404, 'no such upload (finished, cancelled, or left for a day and deleted)');
    }
  }

  private received(uploadId: string): number {
    return fs.statSync(this.partialPath(uploadId), { throwIfNoEntry: false })?.size ?? 0;
  }

  private partialPath(uploadId: string) {
    return path.join(this.partialDir, uploadId);
  }

  private metaPath(uploadId: string) {
    return path.join(this.partialDir, `${uploadId}.json`);
  }

  private writeIndex(): Promise<void> {
    return fileWrites.writeJson(this.indexFile, { records: [...this.records.values()] }, { indent: 1, generations: 2 });
  }

  private save(): Promise<void> {
    return this.writeIndex().catch((e: Error) => {
      console.warn('attachments: could not save index:', e.message);
    });
  }
}

/**
 * GET /machine/attachments/<id> (docs/attachments.md): what a machine's daemon may fetch. `machineId` is the machine its
 * token proved, or undefined; it gets only an attachment the portal handed it (grant) lately.
 */
export function machineAttachment(store: AttachmentStore, machineId: string | undefined, id: string): { status: 401 | 404; error: string } | { record: AttachmentRecord; file: string } {
  if (!machineId) return { status: 401, error: 'a machine token is required' };
  const a = store.get(id);
  if (!a || !store.granted(machineId, a.id)) return { status: 404, error: 'no such attachment for this machine' };
  return { record: a, file: store.pathOf(a) };
}

/**
 * fetch_attachment from an agent on a machine: the record, as JSON, and leave for that machine's daemon to fetch the
 * file, which it then does into the agent's Inbox itself (machine/daemon.ts).
 *
 * w10944: a file named like a packed player that the portal did not mark as one goes out as `file-<name>`. A daemon from
 * before the mark goes by the name alone; under this one it puts the file in the Inbox too, as today's daemon does.
 */
export function attachmentForMachine(store: AttachmentStore, machineId: string, id: unknown): string {
  const [a] = store.resolve([String(id ?? '')]);
  store.grant(machineId, [a.id]);
  const ref = publicRef(a);
  if (playerAttachmentOf(ref.name) && !ref.publishedPlayer) {
    const name = `file-${ref.name}`;
    return JSON.stringify({ ...ref, name, ...attachmentKind(name) });
  }
  return JSON.stringify(ref);
}

/**
 * The files a request's workers published, as a block that travels outside any cut of their report (w2417: w2402's three
 * zips and w2403's one were cut off the report its waiting worker got). Empty when there are none.
 */
export function publishedFilesBlock(records: readonly Pick<AttachmentRecord, 'id' | 'name' | 'size'>[], whose: string): string {
  if (!records.length) return '';
  return `Published files of ${whose} (publish_attachment; hand one on with attachments: [id], or get your own copy with fetch_attachment): ${records.map((r) => `${r.name} (${fmtBytes(r.size)}) ${r.id}`).join('; ')}.`;
}

/**
 * w11838: before packing a ~2 GB player, the daemon may ask if the portal already holds a live publishedPlayer for
 * cache entry `key` (`<40 hex sha>-<win|mac|linux>`). Touches `lastUsedAt` when found.
 */
export async function checkPlayerForMachine(store: AttachmentStore, key: unknown): Promise<string> {
  const existing = await store.publishedPlayerByKey(String(key ?? '').trim());
  if (existing) store.touch([existing.id]);
  return JSON.stringify({ existing: existing ? publicRef(existing) : null });
}

/**
 * publish_attachment from an agent on a machine (docs/attachments.md, "Agents' files"): open an upload of the file its
 * daemon announced (name, size, SHA-256, and w10944 `player`: the cache entry it packed, which the daemon sends only for
 * a player it packed itself, never for a file its agent named), bound to that machine, and answer what the daemon sends it by, as JSON.
 */
export function uploadForMachine(store: AttachmentStore, machineId: string, a: Record<string, unknown>, origin: Pick<UploadOrigin, 'uploadedBy' | 'source' | 'session'>): string {
  if (typeof a.sha256 !== 'string') throw new AttachmentError(400, "sha256: the daemon sends the file's SHA-256");
  const u = store.begin({ name: a.name, size: a.size, sha256: a.sha256, machineId, ...origin, ...(a.player !== undefined ? { publishedPlayer: a.player } : {}) });
  return JSON.stringify({ uploadId: u.uploadId, name: u.name, size: u.size, chunkBytes: u.chunkBytes });
}

/**
 * PUT /machine/attachments/uploads/<uploadId>?offset=N (a chunk) and GET (where to resume), for a machine's daemon
 * sending a file its agent published (publish_attachment, docs/attachments.md "Agents' files"), with its own token.
 * `machineId`: the machine the token proved, or undefined; only that machine's uploads answer. JSON; the last chunk
 * answers the attachment's public record.
 */
export async function machineUploadHttp(store: AttachmentStore, machineId: string | undefined, req: IncomingMessage, res: ServerResponse, uploadId: string, offset: number) {
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  try {
    if (!machineId) return reply(401, { error: 'a machine token is required' });
    store.machineUpload(machineId, uploadId);
    if (req.method === 'GET') return reply(200, store.status(uploadId));
    if (req.method !== 'PUT') return reply(405, { error: 'GET or PUT' });
    const len = Number(req.headers['content-length']);
    const r = await store.append(uploadId, offset, req, MAX_CHUNK_BYTES, Number.isFinite(len) ? len : undefined);
    return reply(200, { received: r.received, size: r.size, ...(r.attachment ? { attachment: publicRef(r.attachment) } : {}) });
  } catch (e) {
    const r = e instanceof AttachmentError ? e : new AttachmentError(500, (e as Error).message);
    if (req.method === 'PUT' && !req.readableEnded) req.resume();
    return reply(r.status, { error: r.message, ...(r.received === undefined ? {} : { received: r.received }) });
  }
}

/** What agents and the page get of a record: no uploader or dates. */
export function publicRef(r: AttachmentRef): AttachmentRef {
  return { id: r.id, name: r.name, size: r.size, sha256: r.sha256, kind: r.kind, mediaType: r.mediaType, ...(r.publishedPlayer === true ? { publishedPlayer: true as const } : {}) };
}

export const INBOX_IGNORE = '# Files people attached in FF Factory (docs/attachments.md): never committed.\n*\n';

/** Where `ref`'s copy goes below `folder`; nothing is made. */
export function inboxPlace(folder: string, ref: { id: string; name: string }): string {
  // The id is part of a file name here: only ever "att_" and 12 letters or digits.
  if (!ATTACHMENT_ID.test(ref.id)) throw new Error(`not an attachment id: ${JSON.stringify(ref.id).slice(0, 40)}`);
  return path.join(folder, INBOX_DIR, inboxName({ id: ref.id, name: attachmentName(ref.name) }));
}

/**
 * Make `<folder>/Inbox/` (with its .gitignore of "*") and return where `ref`'s copy goes. Shared with the machine
 * daemon, which writes its copies itself.
 */
export async function prepareInbox(folder: string, ref: { id: string; name: string }): Promise<string> {
  const dest = inboxPlace(folder, ref);
  const dir = path.dirname(dest);
  await fs.promises.mkdir(dir, { recursive: true });
  // The agent can write in its folder, and this process may write where the agent may not (w11548): never through a link.
  // isLink: lstat alone calls a junction a Low worker made a plain folder on Windows.
  if (isLink(dir) || !(await fs.promises.lstat(dir)).isDirectory()) throw new Error(`${dir} is a link, not a folder: nothing was written there`);
  const ignore = path.join(dir, '.gitignore');
  await fs.promises.writeFile(ignore, INBOX_IGNORE, { flag: 'wx' }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'EEXIST') throw e;
  });
  return dest;
}

/**
 * The file an agent may publish as an attachment (publish_attachment): `file` (absolute, or relative to `cwd`) must be a
 * non-empty file inside one of `roots` (its working folder, its own temp folder), after links are followed, so an agent
 * cannot make FF Factory read a file it may not (the portal's data, another sandbox, a protected path) and hand it out.
 */
export async function publishableFile(
  cwd: string,
  file: unknown,
  roots: string[],
  outside = "only files in your working folder or your own temp folder (TMP) may be published; copy it there first (a save from the game's saves folder too)",
): Promise<{ path: string; size: number }> {
  const raw = String(file ?? '').trim();
  if (!raw) throw new AttachmentError(400, 'file: give the path of the file to publish');
  const want = path.resolve(cwd, raw);
  const real = await fs.promises.realpath(want).catch(() => undefined);
  const st = real ? await fs.promises.stat(real).catch(() => undefined) : undefined;
  if (!real || !st?.isFile()) throw new AttachmentError(404, `${raw}: no such file on this computer`);
  if (st.size <= 0) throw new AttachmentError(400, `${raw}: the file is empty`);
  const fold = (p: string) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
  const inside = await Promise.all(
    roots.map(async (r) => {
      const root = await fs.promises.realpath(r).catch(() => undefined);
      return !!root && fold(real).startsWith(fold(root.endsWith(path.sep) ? root : root + path.sep));
    }),
  );
  if (!inside.some(Boolean)) throw new AttachmentError(403, `${raw}: ${outside}`);
  return { path: real, size: st.size };
}

/** Text attachments whose secrets are masked on arrival (w1584): logs, text, JSON, Markdown, CSV, up to 64 MB. */
const REDACTED_TEXT = /\.(?:log|txt|json|jsonl|md|csv|ya?ml)$/i;
const REDACT_MAX_BYTES = 64 * 1024 * 1024;

/** Mask the secrets of a text attachment in place (server/scrubSecrets.ts); its SHA-256 and size, new when it changed. */
export async function redactTextFile(file: string, name: string, sha256: string, size: number): Promise<{ sha256: string; size: number; redacted: number }> {
  if (!REDACTED_TEXT.test(name) || size > REDACT_MAX_BYTES) return { sha256, size, redacted: 0 };
  const buf = await fs.promises.readFile(file);
  // A file that is not UTF-8 text (a binary under a text name) is kept as it came.
  const text = buf.toString('utf8');
  if (Buffer.byteLength(text) !== buf.length) return { sha256, size, redacted: 0 };
  const { text: clean, n } = redactFileText(name, text);
  if (!n) return { sha256, size, redacted: 0 };
  await fs.promises.writeFile(file, clean);
  return { sha256: await sha256File(file), size: Buffer.byteLength(clean), redacted: n };
}

/** A file's SHA-256, read as a stream. */
export async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(fs.createReadStream(file), async function* (src: AsyncIterable<Buffer>) {
    for await (const c of src) h.update(c);
  });
  return h.digest('hex');
}

/** A Content-Disposition that downloads (never shows) a file, with its name in ASCII and in UTF-8. */
export function downloadDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** The names in the store's folders. */
interface Listed {
  blobs: [folder: string, names: string[]][];
  partials: string[];
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

async function safeListAsync(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

/**
 * w4613: the packed players open pair runs name (WorkItem.pair.player), which retention keeps however long the run waits for
 * room: w4622 sat queued 58 h behind a paused computer and its leg found att_9l7wtia4s4kf pruned after its 2 days.
 */
export function pairPlayerIds<W extends { pair?: { player?: { id: string } } }>(work: Iterable<W>, open: (w: W) => boolean): string[] {
  const out: string[] = [];
  for (const w of work) if (w.pair?.player?.id && open(w)) out.push(w.pair.player.id);
  return out;
}
