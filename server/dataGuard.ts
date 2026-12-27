// The portal's data disk guard (w859, asked by Lothsahn: "We should keep worker transcripts and numbers for at least
// 7 days. But make sure we don't run the portal out of disk"). The transcripts in data/transcripts grow without bound
// (nothing pruned them before), and the spend record (server/spend.ts) needs them readable for as long as a request's
// numbers are being looked at. So, by how full the disk holding data/ is:
//
//   below gzipAtUsedPercent   nothing happens;
//   from gzipAtUsedPercent    every transcript idle for gzipIdleHours is compressed (lossless: readable, searchable, and
//                             written to again if its session is resumed, server/store.ts);
//   from pruneAtUsedPercent   transcripts whose retention has ended are deleted, oldest first, only as many as it takes
//                             to get back PRUNE_MARGIN points below the threshold. A transcript's retention ends retainDays
//                             after the last request it served closed (SpendStore.protectedUntil): never while one is open,
//                             never for an orchestrator's or the ops worker's own conversation. The request's cost record
//                             (data/spend.json) is not touched by a prune;
//   from alertAtUsedPercent   if that still left the disk this full, it says so (the log, and a notice for the dispatcher),
//                             because everything left is inside the retention window or is not a transcript: it never
//                             deletes inside the window, so a person decides (a bigger disk, a shorter window).
//
// w11647 (lothsahn: "Keep all transcript text"): nothing is deleted unless a person sets dataGuard.deleteChats to true, which is no
// default anywhere; the prune step above then only says what it would have been. Nor is anything deleted while a project's move is open (w11603, server/moveHold.ts);
// compressing and the notice go on. Every chat deleted is a line in data/data-guard-deleted.jsonl, and a picture that an open
// request, a waiting card or an orchestrator's chat still names stays when its chat goes.
//
// The thresholds rest on docs/spend.md "Data guard": the numbers measured there (size, growth, gzip ratio).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileWrites } from './writeLane.ts';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { SpendStore } from './spend.ts';
import type { DataGuardConfig, Footprint } from '../shared/spend.ts';
export type { DataGuardConfig, Footprint };
import { TAIL_FILE_BYTES, writeTailFile, type Store } from './store.ts';
import { filePieces, lineBlocks } from './filePieces.ts';
import { mediaHolds } from './mediaRetention.ts';
import { whileCleaning } from './whileCleaning.ts';

const gzipAsync = promisify(zlib.gzip);
const yieldNow = () => new Promise<void>((r) => setImmediate(r));
export const DATA_GUARD_DEFAULTS: DataGuardConfig = { retainDays: 7, gzipAtUsedPercent: 50, pruneAtUsedPercent: 75, alertAtUsedPercent: 90, gzipIdleHours: 24, everyMinutes: 60, deleteChats: false, movePauseDays: 14 };
/** A prune stops this many points of disk below pruneAtUsedPercent, so it does not run again an hour later. */
export const PRUNE_MARGIN = 5;

export function dataGuardSettings(c: { dataGuard?: Partial<DataGuardConfig> } | undefined): DataGuardConfig {
  const g = { ...DATA_GUARD_DEFAULTS, ...(c?.dataGuard ?? {}) };
  const num = (v: unknown, d: number, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
  const out: DataGuardConfig = {
    retainDays: num(g.retainDays, 7, 1, 3650),
    gzipAtUsedPercent: num(g.gzipAtUsedPercent, 50, 5, 95),
    pruneAtUsedPercent: num(g.pruneAtUsedPercent, 75, 10, 98),
    alertAtUsedPercent: num(g.alertAtUsedPercent, 90, 20, 99),
    gzipIdleHours: num(g.gzipIdleHours, 24, 0, 24 * 365),
    everyMinutes: num(g.everyMinutes, 60, 5, 1440),
    // w11647: off unless someone wrote true (never a "true" in quotes): transcript text is kept with no time limit.
    deleteChats: g.deleteChats === true,
    movePauseDays: num(g.movePauseDays, 14, 0, 60),
  };
  // The steps keep their order.
  out.pruneAtUsedPercent = Math.max(out.pruneAtUsedPercent, out.gzipAtUsedPercent);
  out.alertAtUsedPercent = Math.max(out.alertAtUsedPercent, out.pruneAtUsedPercent);
  return out;
}

export interface TranscriptFile {
  id: string;
  bytes: number;
  mtimeMs: number;
  gz: boolean;
}

export interface GuardPlan {
  level: 'ok' | 'gzip' | 'prune' | 'alert';
  gzip: string[];
  prune: string[];
  /** Bytes the plan expects to free by pruning (a compressed file counts its own size). */
  freeing: number;
  /** Bytes that sit past the guard's reach: transcripts still inside their retention. */
  protectedBytes: number;
  alert?: string;
}

const GB = 1024 ** 3;
const gb = (n: number) => `${(n / GB).toFixed(1)} GB`;

/**
 * What to do now. `protectedUntil(id)`: ms until which a transcript must stay (Infinity: always; undefined: no record, so its
 * file time plus the retention). `paused`: why nothing is deleted now; `prune` is then what would go. Pure: the runner does
 * the compressing and deleting.
 */
export function planGuard(files: readonly TranscriptFile[], disk: { usedBytes: number; totalBytes: number }, protectedUntil: (id: string) => number | undefined, now: number, c: DataGuardConfig, paused?: string): GuardPlan {
  const used = disk.totalBytes > 0 ? (disk.usedBytes / disk.totalBytes) * 100 : 0;
  const keepUntil = (f: TranscriptFile) => protectedUntil(f.id) ?? f.mtimeMs + c.retainDays * 86_400_000;
  const protectedBytes = files.filter((f) => keepUntil(f) > now).reduce((a, f) => a + f.bytes, 0);
  const plan: GuardPlan = { level: 'ok', gzip: [], prune: [], freeing: 0, protectedBytes };
  if (used < c.gzipAtUsedPercent) return plan;
  plan.level = 'gzip';
  plan.gzip = files
    .filter((f) => !f.gz && now - f.mtimeMs >= c.gzipIdleHours * 3_600_000)
    .sort((a, b) => b.bytes - a.bytes)
    .map((f) => f.id);
  if (used >= c.pruneAtUsedPercent) {
    plan.level = 'prune';
    const target = ((c.pruneAtUsedPercent - PRUNE_MARGIN) / 100) * disk.totalBytes;
    const need = disk.usedBytes - target;
    for (const f of files.filter((x) => keepUntil(x) <= now).sort((a, b) => keepUntil(a) - keepUntil(b))) {
      if (plan.freeing >= need) break;
      plan.prune.push(f.id);
      plan.freeing += f.bytes;
    }
    if (paused && used >= c.alertAtUsedPercent) {
      plan.level = 'alert';
      plan.alert = `the portal's data disk is ${used.toFixed(0)}% used (${gb(disk.usedBytes)} of ${gb(disk.totalBytes)}) and the guard deletes nothing: ${paused}. It could free ${gb(plan.freeing)} of old chats. Free space elsewhere on that disk (large files nothing uses: retention, docs/retention.md) or enlarge it.`;
    } else if (used >= c.alertAtUsedPercent && plan.freeing < need) {
      plan.level = 'alert';
      plan.alert = `the portal's data disk is ${used.toFixed(0)}% used (${gb(disk.usedBytes)} of ${gb(disk.totalBytes)}); the guard can free ${gb(plan.freeing)} of the ${gb(need)} it needs, because the other transcripts (${gb(protectedBytes)}) are inside their ${c.retainDays}-day retention. It deletes nothing inside it: free space elsewhere on that disk, enlarge it, or shorten dataGuard.retainDays.`;
    }
  }
  return plan;
}

/** The transcript files of a folder. */
export function listTranscripts(dir: string): TranscriptFile[] {
  const out: TranscriptFile[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const m = /^(.+)\.jsonl(\.gz)?$/.exec(n);
    if (!m) continue;
    try {
      const st = fs.statSync(path.join(dir, n));
      out.push({ id: m[1], bytes: st.size, mtimeMs: st.mtimeMs, gz: !!m[2] });
    } catch {
      // gone meanwhile
    }
  }
  return out;
}

/** The disk holding `dir`: used and total bytes. undefined where the OS cannot say. */
export function diskOf(dir: string): { usedBytes: number; totalBytes: number } | undefined {
  try {
    const s = fs.statfsSync(dir);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    return total > 0 ? { usedBytes: total - free, totalBytes: total } : undefined;
  } catch {
    return undefined;
  }
}

export interface GuardRun {
  at: string;
  level: GuardPlan['level'];
  usedPercent?: number;
  gzipped: number;
  gzippedFrom: number;
  gzippedTo: number;
  /** Chats deleted, and their transcripts' bytes. */
  pruned: number;
  prunedBytes: number;
  /** Pictures deleted with them, and those of theirs that stayed because something names them. */
  pictures: number;
  pictureBytes: number;
  picturesKept: number;
  /** Nothing was deleted: why, and what would have been. */
  held?: { why: string; chats: number; bytes: number };
  alert?: string;
  error?: string;
}

/**
 * Compress one transcript: written beside it, checked by reading it back, then the plain file goes. Returns its bytes before and
 * after. Read, compressed and checked about 1 MB at a time (w11540): whole, a 500 MB one took over 1 GB. The compressing runs off
 * the main thread (the pool's), so the portal keeps answering.
 */
export async function gzipFile(file: string): Promise<{ from: number; to: number } | undefined> {
  // Lines on their way to it (w11167): it is written to, so not idle. Checked again below, in the same turn as the swap.
  if (fileWrites.busy(file) || !fs.existsSync(file)) return undefined;
  const out = `${file}.gz`;
  const tmp = `${out}.tmp`;
  const hash = createHash('sha256');
  let bytes = 0;
  // Its last pieces, a little over what the tail file takes.
  const last: Buffer[] = [];
  let lastBytes = 0;
  const read = async function* () {
    for await (const p of filePieces(file)) {
      hash.update(p);
      bytes += p.length;
      last.push(p);
      lastBytes += p.length;
      while (lastBytes - last[0].length > TAIL_FILE_BYTES) lastBytes -= last.shift()!.length;
      yield p;
    }
  };
  try {
    await pipeline(Readable.from(read()), zlib.createGzip({ level: 9 }), fs.createWriteStream(tmp));
    const back = createHash('sha256');
    for await (const p of filePieces(tmp, { gz: true })) back.update(p);
    // Only if nothing was appended meanwhile (a session resumed mid-pass) and the copy reads back whole.
    if (!hash.digest().equals(back.digest()) || fileWrites.busy(file) || fs.statSync(file).size !== bytes) {
      fs.rmSync(tmp, { force: true });
      return undefined;
    }
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; // deleted meanwhile
    throw e;
  }
  const to = fs.statSync(tmp).size;
  fs.renameSync(tmp, out);
  writeTailFile(out, Buffer.concat(last)); // its last lines, so a tail read never unzips it whole (w2026)
  fs.rmSync(file, { force: true });
  return { from: bytes, to };
}

const removeTranscript = (dir: string, id: string) => fileWrites.remove(path.join(dir, `${id}.jsonl`), path.join(dir, `${id}.jsonl.gz.tail`), path.join(dir, `${id}.jsonl.gz`));

/** The deletion record beside data/transcripts, rotated once to `.1` at this size. */
export const DELETED_FILE = 'data-guard-deleted.jsonl';
const RECORD_MAX_BYTES = 5 * 1024 * 1024;

/** One line of the record: a chat the guard deleted, so a later check can tell it from a lost one. */
export interface DeletedChat {
  at: string;
  id: string;
  bytes: number;
  /** File names under data/uploads/<id>/ that went with it. */
  pictures: string[];
  pictureBytes: number;
  /** Those that stayed: something still names them. */
  kept?: string[];
}

async function recordDeleted(file: string, d: DeletedChat) {
  const size = await fsp.stat(file).then((s) => s.size, () => 0);
  if (size > RECORD_MAX_BYTES) await fsp.rename(file, `${file}.1`);
  await fsp.appendFile(file, JSON.stringify(d) + '\n', { mode: 0o600 });
}

interface Picture {
  name: string;
  /** Its name without the extension: how a chat, a request and a card refer to it (/api/uploads/<session>/<id>). */
  id: string;
  bytes: number;
}

/** The pictures of a chat. Its tombstone (mediaRetention.ts) is none. */
async function picturesOf(dir: string): Promise<Picture[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: Picture[] = [];
  for (const e of entries) {
    if (!e.isFile() || e.name.startsWith('.')) continue;
    const st = await fsp.stat(path.join(dir, e.name)).catch(() => undefined);
    if (st) out.push({ name: e.name, id: path.parse(e.name).name, bytes: st.size });
  }
  return out;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ONLY_UUID = new RegExp(`^${UUID.source}$`);

/**
 * Which of `ids` the texts name. A picture's id is a uuid, found wherever it stands (in JSON an escape such as \n is glued to it);
 * any other name is looked for as it is, which can only keep one too many.
 */
class NamedPictures {
  readonly named = new Set<string>();
  private readonly uuids = new Set<string>();
  private readonly others: string[] = [];

  constructor(ids: Iterable<string>) {
    for (const id of new Set(ids)) {
      if (ONLY_UUID.test(id)) this.uuids.add(id);
      else this.others.push(id);
    }
  }

  read(text: string) {
    if (this.uuids.size) for (const [id] of text.matchAll(UUID)) if (this.uuids.has(id)) this.named.add(id);
    for (const id of this.others) if (text.includes(id)) this.named.add(id);
  }

  /** A transcript, about 1 MB at a time (w11540). Throws when it cannot be read whole. */
  async readTranscript(file: string) {
    await fileWrites.landedWithin(file, 5_000);
    const gz = !fs.existsSync(file);
    for await (const block of lineBlocks(filePieces(gz ? `${file}.gz` : file, { gz }))) {
      this.read(block.toString('latin1'));
      await yieldNow();
    }
  }
}

/** Why the guard deletes nothing now, or undefined when it may. `move`: a project's move is open until then (moveHold.ts). */
export function guardPause(c: DataGuardConfig, move?: { until: number }): string | undefined {
  if (!c.deleteChats) return 'chats are kept with no time limit (dataGuard.deleteChats is not true)';
  return move ? `deleting is paused until ${new Date(move.until).toISOString()} because a project's move is not finished (dataGuard.movePauseDays)` : undefined;
}

/** One pass: measure, plan, compress, delete (unless paused), record in the spend record which transcripts are which. */
export async function runDataGuard(o: {
  dir: string;
  spend: SpendStore;
  store: Pick<Store, 'sessions'> & Partial<Pick<Store, 'work'>>;
  config: DataGuardConfig;
  move?: { until: number };
  /** Default: `uploads` beside `dir`; the deletion record is beside `dir` too. */
  uploads?: string;
  now?: number;
  disk?: () => { usedBytes: number; totalBytes: number } | undefined;
}): Promise<GuardRun> {
  const now = o.now ?? Date.now();
  const c = o.config;
  const uploads = o.uploads ?? path.join(path.dirname(o.dir), 'uploads');
  const record = path.join(path.dirname(o.dir), DELETED_FILE);
  const run: GuardRun = { at: new Date(now).toISOString(), level: 'ok', gzipped: 0, gzippedFrom: 0, gzippedTo: 0, pruned: 0, prunedBytes: 0, pictures: 0, pictureBytes: 0, picturesKept: 0 };
  const paused = guardPause(c, o.move);
  const disk = (o.disk ?? (() => diskOf(o.dir)))();
  if (!disk) return { ...run, error: 'the disk holding data/ could not be measured' };
  run.usedPercent = (disk.usedBytes / disk.totalBytes) * 100;
  const files = listTranscripts(o.dir);
  // A session that is running now keeps its plain file whatever its age says.
  const live = (id: string) => {
    const s = o.store.sessions.get(id);
    return !!s && (s.status === 'running' || s.status === 'starting' || s.status === 'waiting_permission');
  };
  // The chats of open requests and waiting cards stay whole; what those say is searched for pictures below.
  const holds = mediaHolds(o.store.sessions.values(), o.store.work?.values() ?? []);
  // A transcript whose session was removed goes as soon as its retention ends, with or without disk pressure.
  const orphans = new Set(
    files
      .filter((f) => {
        if (o.store.sessions.has(f.id) || holds.sessions.has(f.id)) return false;
        // Only a transcript the spend record knows: a file with no session and no record may be a state.json restored from an older copy.
        const until = o.spend.protectedUntil(f.id, c.retainDays);
        return until !== undefined && until <= now;
      })
      .map((f) => f.id),
  );
  // An orchestrator's or the ops worker's chat is never deleted, also one the spend record does not know.
  const chat = (id: string) => ['orchestrator', 'ops'].includes(o.store.sessions.get(id)?.kind ?? '');
  const keepUntil = (id: string) => (holds.sessions.has(id) || chat(id) ? Infinity : o.spend.protectedUntil(id, c.retainDays));
  const plan = planGuard(files.filter((f) => !live(f.id) && (paused || !orphans.has(f.id))), disk, keepUntil, now, c, paused);
  run.level = plan.level;
  if (plan.alert) run.alert = plan.alert;
  for (const id of plan.gzip) {
    try {
      const r = await gzipFile(path.join(o.dir, `${id}.jsonl`));
      await yieldNow();
      if (!r) continue;
      run.gzipped++;
      run.gzippedFrom += r.from;
      run.gzippedTo += r.to;
      o.spend.setTranscript(id, { state: 'gz', bytes: r.to });
    } catch (e) {
      run.error = (e as Error).message;
    }
  }
  const bytesOf = new Map(listTranscripts(o.dir).map((f) => [f.id, f.bytes]));
  const ids = [...new Set([...orphans, ...plan.prune])].filter((id) => bytesOf.has(id));
  if (paused) {
    run.held = { why: paused, chats: ids.length, bytes: ids.reduce((a, id) => a + bytesOf.get(id)!, 0) };
    return run;
  }
  if (!ids.length) return run;
  // w11651: a chat's pictures go with it, so never beside another that deletes these files; the next pass does it.
  const turn = await whileCleaning(path.dirname(uploads), 'data guard', async () => {
    const due: { id: string; pictures: Picture[] }[] = [];
    for (const id of ids) {
      try {
        due.push({ id, pictures: await picturesOf(path.join(uploads, id)) });
      } catch (e) {
        run.error = `the pictures of ${id} could not be listed, so it stays: ${(e as Error).message}`;
      }
    }
    // Pictures something still names stay when their chat goes: an open request, a waiting card, or an orchestrator's own chat.
    const names = new NamedPictures(due.flatMap((d) => d.pictures.map((p) => p.id)));
    let unread = false;
    if (due.some((d) => d.pictures.length)) {
      names.read(holds.text);
      const going = new Set(ids);
      for (const id of bytesOf.keys()) {
        const kind = o.store.sessions.get(id)?.kind;
        const role = o.spend.session(id)?.role;
        if (going.has(id) || !((kind && kind !== 'worker') || (role && role !== 'worker'))) continue;
        try {
          await names.readTranscript(path.join(o.dir, `${id}.jsonl`));
        } catch (e) {
          unread = true;
          run.error = `the orchestrator chat ${id} could not be read (${(e as Error).message}): old chats with pictures stay until it can be, because it may name them`;
          break;
        }
      }
    }
    for (const { id, pictures } of due) {
      if (unread && pictures.length) continue;
      // Written to, or its session started again, since the plan (w11167).
      if (fileWrites.busy(path.join(o.dir, `${id}.jsonl`)) || live(id)) continue;
      const kept = pictures.filter((p) => names.named.has(p.id));
      const gone = pictures.filter((p) => !names.named.has(p.id));
      const bytes = bytesOf.get(id)!;
      const pictureBytes = gone.reduce((a, p) => a + p.bytes, 0);
      try {
        // Written first: a stop half way leaves a line too many, never a deletion nobody can explain.
        await recordDeleted(record, { at: run.at, id, bytes, pictures: gone.map((p) => p.name), pictureBytes, ...(kept.length ? { kept: kept.map((p) => p.name) } : {}) });
      } catch (e) {
        // A disk too full to write to must not stop what frees it.
        run.error = `${record} could not be written: ${(e as Error).message}`;
      }
      try {
        await removeTranscript(o.dir, id);
        run.pruned++;
        run.prunedBytes += bytes;
        o.spend.setTranscript(id, { state: 'pruned', prunedAt: run.at });
        if (kept.length) for (const p of gone) await fileWrites.remove(path.join(uploads, id, p.name));
        else await fileWrites.removeTree(path.join(uploads, id));
        run.pictures += gone.length;
        run.pictureBytes += pictureBytes;
        run.picturesKept += kept.length;
      } catch (e) {
        run.error = (e as Error).message;
      }
    }
  });
  if ('held' in turn) run.held = { why: `${turn.held} is deleting files`, chats: ids.length, bytes: ids.reduce((a, id) => a + bytesOf.get(id)!, 0) };
  return run;
}

const mb = (n: number) => `${(n / 1048576).toFixed(n > 0 && n < 10 * 1048576 ? 1 : 0)} MB`;

/** The log line of every pass. */
export function guardLine(r: GuardRun): string {
  return [
    `data guard: ${r.level} at ${r.usedPercent?.toFixed(0) ?? '?'}% used; deleted ${r.pruned} chat(s) and ${r.pictures} picture(s) (${mb(r.prunedBytes + r.pictureBytes)})`,
    ...(r.picturesKept ? [`kept ${r.picturesKept} picture(s) of theirs that a request, a card or an orchestrator's chat still names`] : []),
    `compressed ${r.gzipped} transcript(s) (${mb(r.gzippedFrom)} to ${mb(r.gzippedTo)})`,
    ...(r.held ? [`${r.held.why}; without that ${r.held.chats} chat(s) (${mb(r.held.bytes)}) would go now`] : []),
  ].join('; ');
}

export function footprint(dir: string, now = Date.now(), sampleRatio?: number): Footprint {
  const names = (() => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [] as string[];
    }
  })();
  let files = 0;
  let bytes = 0;
  let gzFiles = 0;
  let gzBytes = 0;
  const days = new Map<string, { files: number; bytes: number }>();
  const all: { id: string; bytes: number }[] = [];
  for (const n of names) {
    const m = /^(.+)\.jsonl(\.gz)?$/.exec(n);
    if (!m) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(path.join(dir, n));
    } catch {
      continue;
    }
    if (m[2]) {
      gzFiles++;
      gzBytes += st.size;
      continue;
    }
    files++;
    bytes += st.size;
    all.push({ id: m[1], bytes: st.size });
    const born = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
    const d = new Date(born).toISOString().slice(0, 10);
    const e = days.get(d) ?? { files: 0, bytes: 0 };
    e.files++;
    e.bytes += st.size;
    days.set(d, e);
  }
  const cutoff = new Date(now - 14 * 86_400_000).toISOString().slice(0, 10);
  const perDay = [...days].filter(([d]) => d >= cutoff).sort((a, b) => b[0].localeCompare(a[0])).map(([day, v]) => ({ day, ...v }));
  const growthPerDay = perDay.length ? perDay.reduce((a, d) => a + d.bytes, 0) / perDay.length : 0;
  const ratio = sampleRatio;
  return {
    at: new Date(now).toISOString(),
    files,
    bytes,
    gzFiles,
    gzBytes,
    perDay,
    growthPerDay,
    biggest: all.sort((a, b) => b.bytes - a.bytes).slice(0, 5),
    disk: diskOf(dir),
    projected7d: { plain: bytes + 7 * growthPerDay, compressed: ratio ? (bytes + 7 * growthPerDay) * ratio : 0 },
    ...(ratio ? { gzipRatio: ratio } : {}),
  };
}

/** The gzip ratio (compressed / plain) of a sample of the plain transcripts, biggest first: measured, not assumed. */
export function sampleGzipRatio(dir: string, maxFiles = 8, maxBytes = 64 * 1024 * 1024): number | undefined {
  const plain = listTranscripts(dir).filter((f) => !f.gz && f.bytes > 0).sort((a, b) => b.bytes - a.bytes);
  let from = 0;
  let to = 0;
  for (const f of plain.slice(0, maxFiles)) {
    if (f.bytes > maxBytes) continue;
    try {
      const raw = fs.readFileSync(path.join(dir, `${f.id}.jsonl`));
      from += raw.length;
      to += zlib.gzipSync(raw, { level: 6 }).length;
    } catch {
      // gone meanwhile
    }
  }
  return from > 0 ? to / from : undefined;
}

let ratioCache: { at: number; ratio: number | undefined } | undefined;
/** sampleGzipRatio, remembered for six hours: it compresses a sample, which is not free. */
export function gzipRatioCached(dir: string, now = Date.now()): number | undefined {
  // Never compresses on the caller's turn: the first call starts a background sample and answers nothing yet.
  if (!ratioCache || now - ratioCache.at > 6 * 3_600_000) {
    ratioCache = { at: now, ratio: ratioCache?.ratio };
    void sampleGzipRatioAsync(dir, 3, 8 * 1024 * 1024).then((r) => {
      if (r !== undefined) ratioCache = { at: now, ratio: r };
    });
  }
  return ratioCache.ratio;
}

/** sampleGzipRatio without blocking: the pool compresses each file. */
export async function sampleGzipRatioAsync(dir: string, maxFiles = 8, maxBytes = 64 * 1024 * 1024): Promise<number | undefined> {
  const plain = listTranscripts(dir).filter((f) => !f.gz && f.bytes > 0).sort((a, b) => b.bytes - a.bytes);
  let from = 0;
  let to = 0;
  for (const f of plain.filter((x) => x.bytes <= maxBytes).slice(0, maxFiles)) {
    try {
      const raw = fs.readFileSync(path.join(dir, `${f.id}.jsonl`));
      from += raw.length;
      to += (await gzipAsync(raw, { level: 6 })).length;
    } catch {
      // gone meanwhile
    }
  }
  return from > 0 ? to / from : undefined;
}

/** The footprint as text for the spend_report tool. */
export function renderFootprint(f: Footprint, c: DataGuardConfig): string {
  const lines = [`Transcripts: ${f.files} plain file(s), ${gb(f.bytes)}; ${f.gzFiles} compressed, ${gb(f.gzBytes)}.`];
  if (f.disk) lines.push(`Disk holding data/: ${gb(f.disk.usedBytes)} of ${gb(f.disk.totalBytes)} used (${((f.disk.usedBytes / f.disk.totalBytes) * 100).toFixed(0)}%). Guard: compress idle transcripts from ${c.gzipAtUsedPercent}%, delete those more than ${c.retainDays} days past their request's close from ${c.pruneAtUsedPercent}%, say so from ${c.alertAtUsedPercent}%.${c.deleteChats ? '' : ' No chat is deleted (dataGuard.deleteChats is not true): text is kept with no time limit.'}`);
  if (f.perDay.length) lines.push(`Started per day (file birth time): ${f.perDay.slice(0, 8).map((d) => `${d.day} ${d.files} file(s) ${gb(d.bytes)}`).join('; ')}. Average ${gb(f.growthPerDay)} a day.`);
  lines.push(`In 7 days, if nothing is removed: ${gb(f.projected7d.plain)} plain${f.gzipRatio ? `; compressed at the measured ratio ${f.gzipRatio.toFixed(2)}: ${gb(f.projected7d.compressed)}` : ''}.`);
  if (f.biggest.length) lines.push(`Biggest: ${f.biggest.map((b) => `${b.id} ${gb(b.bytes)}`).join(', ')}.`);
  return lines.join('\n');
}
