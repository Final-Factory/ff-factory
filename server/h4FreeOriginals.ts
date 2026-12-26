// w11564: the main portal's originals of the files copyH4Files (h4Files.ts) copied to Final Factory's portal. Each is on the
// disk twice; this deletes the main portal's. Without `apply` it only counts, and writes nothing.
//
// An original goes only when all of this holds, else it stays and is counted under why:
//   - a copy that was not undone lists it (the cell's data/h4-files-copied.json);
//   - the cell has the file now, and both files, read whole just before, have the same SHA-256;
//   - it is Final Factory's alone: not of a session of the main portal's or of both, and nothing the main portal has names it.
// Nothing brings an original back but the cell's copy: a rollback's join copies that to the main portal again.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENT_ID, playerAttachmentOf } from '../shared/attachments.ts';
import { IMPORT_DIR, IMPORT_LIST, sourceSession, type AttachmentImport, type AttachmentRecord } from './attachments.ts';
import { blobOf, entries, FREED_SUFFIX, importName, lstat, plainSize, readRuns, records, references, writeWhole, type AsOwner, type FileSide } from './h4Files.ts';

const KEPT = ['notInCell', 'differs', 'sharedSession', 'portalNames', 'gamePlayer'] as const;
type Why = (typeof KEPT)[number];

export interface FreeCounts {
  /** Originals to delete (or deleted): files checked against the cell's by SHA-256. */
  files: number;
  bytes: number;
  /** Of bytes: also linked from elsewhere (a snapshot on the same disk), so the disk gains them only when that goes too. */
  bytesLinkedElsewhere: number;
  /** Listed as copied, and no longer in the main portal. */
  gone: number;
  /** Originals that stay: the cell has no such file; its file differs; the session is not Final Factory's alone; the main portal's data names it; a packed game player. */
  kept: Record<Why, number>;
}

export interface FreeResult {
  pictures: FreeCounts;
  attachments: FreeCounts & { records: number };
  bytes: number;
  /** Histories of the main portal that do not unpack: what they name is unknown, so nothing is deleted while there is one. */
  unreadableHistories: number;
  freed: boolean;
}

export interface FreeOptions {
  ownerOf: (session: string) => FileSide;
  apply?: boolean;
  /** Runs a write as the account that owns the main portal's data. */
  asOwner?: AsOwner;
  now?: Date;
  /** How long the running main portal has to drop the attachments' records: it looks every minute. */
  waitMs?: number;
  pollMs?: number;
}

const counts = (): FreeCounts => ({ files: 0, bytes: 0, bytesLinkedElsewhere: 0, gone: 0, kept: { notInCell: 0, differs: 0, sharedSession: 0, portalNames: 0, gamePlayer: 0 } });

/** The file's SHA-256; undefined when it is not a plain file or cannot be read whole. */
async function hashOf(file: string): Promise<string | undefined> {
  if (plainSize(file) === undefined) return undefined;
  const h = createHash('sha256');
  try {
    for await (const b of fs.createReadStream(file, { highWaterMark: 1 << 20 })) h.update(b as Buffer);
  } catch {
    return undefined;
  }
  return h.digest('hex');
}

async function same(original: string, copy: string, sha256?: string): Promise<boolean> {
  const [a, b] = await Promise.all([hashOf(original), hashOf(copy)]);
  return a !== undefined && a === b && (sha256 === undefined || a === sha256);
}

/** A few files at once: most are small, and the time goes into opening them. */
async function each<T>(list: readonly T[], fn: (x: T) => Promise<void>) {
  const left = list.values();
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const x of left) await fn(x);
  }));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function freeOriginals(hubRoot: string, cellRoot: string, o: FreeOptions): Promise<FreeResult> {
  const asOwner: AsOwner = o.asOwner ?? ((fn) => fn());
  const hubData = path.join(hubRoot, 'data');
  const cellData = path.join(cellRoot, 'data');
  const runs = readRuns(cellData).filter((r) => !r.undone);
  const named = await references(hubData, o.now ?? new Date());
  const pictures = counts();
  const attachments = { ...counts(), records: 0 };
  const result = (freed: boolean): FreeResult => ({ pictures, attachments, bytes: pictures.bytes + attachments.bytes, unreadableHistories: named.unreadable, freed });
  if (o.apply && named.unreadable) throw new Error(`${named.unreadable} histories of the main portal do not unpack: what they name is unknown, so nothing was deleted`);
  const shared = (sid: string | undefined) => !!sid && ['hub', 'both'].includes(o.ownerOf(sid));
  const count = (c: FreeCounts, st: fs.Stats) => {
    c.files++;
    c.bytes += st.size;
    if (st.nlink > 1) c.bytesLinkedElsewhere += st.size;
  };

  // ---- pictures
  const uploads = path.join(hubData, 'uploads');
  const folders = new Set(entries(uploads, 'dirs')); // not a link to one
  const rels = [...new Set(runs.flatMap((r) => Object.keys(r.pictures)))].filter((rel) => /^[\w-]+\/[\w-]+\.[\w-]+$/.test(rel)).sort();
  await each(rels, async (rel) => {
    const [sid, name] = rel.split('/');
    const file = path.join(uploads, rel);
    const copy = path.join(cellData, 'uploads', rel);
    if (!folders.has(sid) || plainSize(file) === undefined) return void pictures.gone++;
    const why: Why | undefined = shared(sid)
      ? 'sharedSession'
      : named.pictures.has(`${sid}/${name.slice(0, name.lastIndexOf('.'))}`)
        ? 'portalNames'
        : plainSize(copy) === undefined
          ? 'notInCell'
          : (await same(file, copy))
            ? undefined
            : 'differs';
    if (why) return void pictures.kept[why]++;
    const st = lstat(file);
    if (!st) return void pictures.gone++;
    if (o.apply) asOwner(() => fs.rmSync(file));
    count(pictures, st);
  });

  // ---- attachments
  const all = records(hubData, 'the main portal');
  const copied = new Set(runs.flatMap((r) => r.attachments).filter((id) => ATTACHMENT_ID.test(id)));
  const hubs = new Map(all.map((r) => [r.id, r]));
  attachments.gone = [...copied].filter((id) => !hubs.has(id)).length;
  const cells = () => new Map(records(cellData, 'the cell').map((r) => [r.id, r]));
  const inCell = cells();
  const has = (own: Map<string, AttachmentRecord>, r: AttachmentRecord) => own.get(r.id)?.sha256 === r.sha256 && plainSize(blobOf(cellData, r.sha256)) === r.size;
  const bySha = new Map<string, AttachmentRecord[]>();
  for (const r of all) {
    if (!copied.has(r.id)) continue;
    const why: Why | undefined = playerAttachmentOf(r.name) ? 'gamePlayer' : shared(sourceSession(r)) ? 'sharedSession' : named.attachments.has(r.id) ? 'portalNames' : has(inCell, r) ? undefined : 'notInCell';
    if (why) attachments.kept[why]++;
    else bySha.set(r.sha256, [...(bySha.get(r.sha256) ?? []), r]);
  }
  let going: AttachmentRecord[] = [];
  await each([...bySha], async ([sha, list]) => {
    if (await same(blobOf(hubData, sha), blobOf(cellData, sha), sha)) going.push(...list);
    else attachments.kept.differs += list.length;
  });
  if (o.apply && going.length) {
    // The check of them all took minutes: what the cell has now decides.
    const now = cells();
    const still = going.filter((r) => has(now, r));
    attachments.kept.notInCell += going.length - still.length;
    going = still;
  }
  attachments.records = going.length;
  const ids = new Set(going.map((r) => r.id));
  const wanted = new Set(all.filter((r) => !ids.has(r.id)).map((r) => r.sha256));
  for (const sha of new Set(going.map((r) => r.sha256))) {
    const st = wanted.has(sha) ? undefined : lstat(blobOf(hubData, sha));
    if (st) count(attachments, st);
  }
  if (!o.apply) return result(false);
  if (ids.size) await forget(hubData, [...ids], asOwner, o);
  return result(true);
}

/** The running main portal holds its index in memory: it drops the records itself, and its next clean-up the files no record names. */
async function forget(hubData: string, ids: string[], asOwner: AsOwner, o: FreeOptions) {
  const imports = path.join(hubData, 'attachments', IMPORT_DIR);
  const name = `${importName((o.now ?? new Date()).toISOString())}${FREED_SUFFIX}`;
  const [hidden, dir] = [path.join(imports, `.${name}`), path.join(imports, name)];
  asOwner(() => {
    fs.mkdirSync(hidden, { recursive: true });
    writeWhole(path.join(hidden, IMPORT_LIST), { forget: ids } satisfies AttachmentImport);
    fs.renameSync(hidden, dir);
  });
  const until = Date.now() + (o.waitMs ?? 180_000);
  while (lstat(dir)) {
    if (Date.now() > until) {
      // Not left there: a rollback's main portal would drop at its start what the join had just brought back.
      asOwner(() => fs.rmSync(dir, { recursive: true, force: true }));
      throw new Error('the main portal did not take the attachments\' list: is it running? Its attachments stay; the pictures are deleted');
    }
    await sleep(o.pollMs ?? 1000);
  }
}
