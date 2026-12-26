// Crash-safe data files (docs/self-recovery.md, "Crash-safe data files"). On 2026-09-30 BEAST hard-crashed (a WHEA
// hardware error) and Windows left data/state.json full of zero bytes: the rename of a freshly written file had reached
// the disk, its data had not. The server failed to parse it on every start, and the portal stayed down until someone
// restored it by hand. Here every write is fsynced before the rename that makes it current, the last few good versions
// stay beside the file, and a load that finds the file damaged falls back to the newest good version by itself.
import fs from 'node:fs';
import path from 'node:path';
import { fileKey, forgetKey, statKey } from './fileStamps.ts';
import { fileWrites } from './writeLane.ts';

export { statKey };

export interface DurableOptions {
  /** Older versions kept beside the file (see rotate()); 0 keeps none. Default 3. */
  generations?: number;
  /** How far apart the older versions are: .2 moves on at most every spacingMs, .3 every 10 x spacingMs. Default 60 s. */
  spacingMs?: number;
  /** File mode for a new file (tokens: 0o600). Versions share it: they are hard links. */
  mode?: number;
  /**
   * w5957 (N5): write over the file itself, keeping its inode and security descriptor, for a file the worker fences give
   * back (server/daemonReads.ts FENCE_FILE_WRITERS): a rename makes a new file, which a Landlock grant (by inode) does not
   * cover and which on Windows takes its folder's No-Read-Up label. The previous version is first copied to `.1` and
   * fsynced (a copy, not a hard link, which the write would change too), so a crash during the write leaves a torn file
   * that readJsonDurable heals from `.1`: the old or the new content, as with the rename.
   */
  inPlace?: boolean;
  /** Create the file's parent folder before writing (w11383: runs on the write lane, off the event loop). */
  ensureDir?: boolean;
}

/** A data file found damaged at load, and what was done about it. */
export interface DataRecovery {
  file: string;
  /** How to name it when the file name alone is ambiguous ("orchestrator memory person-ben/MEMORY.md"). */
  label?: string;
  /** What was wrong: "all zero bytes", "cut off (not valid JSON: ...)", "missing", "unreadable (EBUSY)", a schema complaint. */
  problem: string;
  /** Where the damaged file was moved (it is never deleted). */
  movedTo?: string;
  /** The version it was restored from, and when that version was written. Absent: no good version, started empty. */
  from?: string;
  fromTime?: string;
  /** When the damaged file was last written: what was lost is roughly fromTime..damagedTime. */
  damagedTime?: string;
}

const DEFAULT_GENERATIONS = 3;
const DEFAULT_SPACING_MS = 60_000;
const isWindows = process.platform === 'win32';

/** Every recovery since this process started, for the restart summary (server/index.ts). */
export const dataRecoveries: DataRecovery[] = [];

export const generationPath = (file: string, k: number) => `${file}.${k}`;

/** Where a damaged file goes: beside it, stamped, never overwriting an earlier one. */
export function asidePath(file: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  let p = `${file}.damaged-${stamp}`;
  for (let i = 2; fs.existsSync(p); i++) p = `${file}.damaged-${stamp}-${i}`;
  return p;
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows refuses a rename or a read for a moment while an indexer or antivirus has the file open. */
const TRANSIENT = new Set(['EBUSY', 'EPERM', 'EACCES']);

export function retrySync<T>(fn: () => T, tries = 5, ms = 50): T {
  for (let i = 1; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (i >= tries || !TRANSIENT.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      sleepSync(ms * i);
    }
  }
}

const mtimeOf = (p: string): number | undefined => fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs;

/** Make a rename in `dir` durable. Windows cannot open a directory for this (NTFS journals the rename itself). */
export function fsyncDir(dir: string) {
  if (isWindows) return;
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // some file systems refuse; the data itself is already on disk
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Keep the version about to be replaced: `.1` is always the previous write (a hard link, so no copy); `.2` takes the
 * old `.1` at most every spacingMs, `.3` the old `.2` at most every 10 x spacingMs. After a crash `.1` is seconds old,
 * `.2` up to a minute, `.3` one to eleven minutes: a failure that damaged every recent write still leaves an older one.
 * A version is replaced only by a newer good one, and a slot moves on only once it is old enough (its content's mtime).
 */
function rotate(file: string, generations: number, spacingMs: number, tries: number, copy = false) {
  if (generations <= 0 || !fs.existsSync(file)) return;
  // inPlace: a version that is still a hard link of the file (written before inPlace) would change with it; copy it apart.
  if (copy) for (let k = 1; k <= generations; k++) unlink(file, generationPath(file, k));
  const now = Date.now();
  let top = 1;
  for (let k = 2; k <= generations; k++) {
    const t = mtimeOf(generationPath(file, k));
    if (t !== undefined && now - t < spacingMs * 10 ** (k - 2)) break;
    top = k;
  }
  for (let k = top; k >= 2; k--) {
    const from = generationPath(file, k - 1);
    if (fs.existsSync(from)) retrySync(() => fs.renameSync(from, generationPath(file, k)), tries);
  }
  const g1 = generationPath(file, 1);
  retrySync(() => fs.rmSync(g1, { force: true }), tries);
  try {
    if (copy) throw new Error('inPlace: a copy');
    fs.linkSync(file, g1);
  } catch {
    // no hard links on this file system (or inPlace): a copy, on disk before it counts
    copySynced(file, g1);
  }
}

function copySynced(from: string, to: string) {
  fs.copyFileSync(from, to);
  const fd = fs.openSync(to, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Replace `g` with a copy of itself when it is the same file as `file` (a hard link). */
function unlink(file: string, g: string) {
  const a = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
  const b = fs.statSync(g, { throwIfNoEntry: false, bigint: true });
  if (!a || !b || a.ino !== b.ino || a.dev !== b.dev || a.ino === 0n) return;
  copySynced(g, `${g}.tmp`);
  fs.renameSync(`${g}.tmp`, g);
}

/** inPlace: the new bytes over the old, cut to their length, fsynced; the same file (inode, security descriptor) stays. */
function writeOver(file: string, data: string | Uint8Array, mode: number) {
  const b = typeof data === 'string' ? Buffer.from(data) : data;
  let fd: number;
  try {
    fd = fs.openSync(file, 'r+');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    fd = fs.openSync(file, 'w', mode);
  }
  try {
    fs.writeSync(fd, b, 0, b.length, 0);
    fs.ftruncateSync(fd, b.length);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

let rotateWarnedAt = 0;

/**
 * Make the fsynced temp file the current one: keep the old version, then rename over. `tries`: attempts at each rename
 * a Windows indexer or antivirus may refuse for a moment, sleeping in between (blocking: only where a caller waits anyway).
 */
function commit(file: string, tmp: string, o: DurableOptions, tries: number) {
  try {
    rotate(file, o.generations ?? DEFAULT_GENERATIONS, o.spacingMs ?? DEFAULT_SPACING_MS, tries);
  } catch (e) {
    // Losing an old version is not worth failing the write; say so now and then.
    if (Date.now() - rotateWarnedAt > 10 * 60_000) {
      rotateWarnedAt = Date.now();
      console.warn(`durable: could not keep the previous version of ${path.basename(file)}: ${(e as Error).message}`);
    }
  }
  retrySync(() => fs.renameSync(tmp, file), tries);
}

/** commit, for the write lane (server/writeLane.ts), whose thread may sleep between tries. */
export const commitDurable = (file: string, tmp: string, o: DurableOptions) => commit(file, tmp, o, 5);

/**
 * Write a file so that a crash at any moment leaves either the old or the new content, never a torn or zeroed file. It holds the
 * thread it runs on for as long as the disk takes: what a running portal saves goes through fileWrites.write (w11167) instead.
 */
export function writeFileDurable(file: string, data: string | Uint8Array, o: DurableOptions = {}) {
  // Older content still on its way would land over this one.
  if (fileWrites.busy(file) && !fileWrites.settleFileSync(file)) throw new Error(`${path.basename(file)}: an earlier write of it is still under way`);
  try {
    replaceDurable(file, data, o);
  } finally {
    forgetKey(file);
  }
}

/** writeFileDurable's own steps, for the write lane's thread. */
export function replaceDurable(file: string, data: string | Uint8Array, o: DurableOptions = {}) {
  if (o.ensureDir) fs.mkdirSync(path.dirname(file), { recursive: true });
  if (o.inPlace) {
    try {
      rotate(file, o.generations ?? DEFAULT_GENERATIONS, o.spacingMs ?? DEFAULT_SPACING_MS, 5, true);
      // w5968 review of #1324: .1's entry on disk before the live file starts to change.
      fsyncDir(path.dirname(file));
    } catch (e) {
      // Still in place (w5968: a rename here would take the file's give-back away until the next start); only this write
      // has no fresh previous version, so a crash inside it falls back to an older generation.
      console.warn(`durable: could not keep the previous version of ${path.basename(file)} (${(e as Error).message}); written in place without it this time`);
    }
    writeOver(file, data, o.mode ?? 0o666);
    return;
  }
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w', o.mode ?? 0o666);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  commit(file, tmp, o, 5);
  fsyncDir(path.dirname(file));
}

export const writeJsonDurable = (file: string, value: unknown, o: DurableOptions & { indent?: number } = {}) =>
  writeFileDurable(file, JSON.stringify(value, null, o.indent) + (o.indent ? '\n' : ''), o);

/** How many UTF-16 units of a big text writeFileDurableAsync encodes at a time. */
export const WRITE_PIECE_CHARS = 1 << 20;

/** A text's pieces (stringifyPrettyPieces) gathered into writes of about `size` UTF-16 units; a bigger piece is cut (textPieces). */
export function* joinedPieces(pieces: readonly string[], size = WRITE_PIECE_CHARS): Generator<string> {
  let group: string[] = [];
  let n = 0;
  for (const p of pieces) {
    if (p.length > size) {
      if (group.length) yield group.join('');
      group = [];
      n = 0;
      yield* textPieces(p, size);
      continue;
    }
    group.push(p);
    n += p.length;
    if (n >= size) {
      yield group.join('');
      group = [];
      n = 0;
    }
  }
  if (group.length) yield group.join('');
}

/**
 * w10825: pre-encoded UTF-8 Buffer pieces (and occasional small strings) gathered into ~`size`-byte Buffer chunks via
 * Buffer.concat so writeFileDurableAsync writes directly to libuv without re-running utf8Write on unchanged JSON.
 */
export function* joinedBufferPieces(pieces: readonly (string | Buffer)[], size = WRITE_PIECE_CHARS): Generator<Buffer> {
  let group: Buffer[] = [];
  let n = 0;
  for (const p of pieces) {
    const b = typeof p === 'string' ? Buffer.from(p, 'utf8') : p;
    if (b.length === 0) continue;
    if (b.length > size) {
      if (group.length) yield group.length === 1 ? group[0]! : Buffer.concat(group, n);
      group = [];
      n = 0;
      for (let i = 0; i < b.length; i += size) yield b.subarray(i, Math.min(b.length, i + size));
      continue;
    }
    group.push(b);
    n += b.length;
    if (n >= size) {
      yield group.length === 1 ? group[0]! : Buffer.concat(group, n);
      group = [];
      n = 0;
    }
  }
  if (group.length) yield group.length === 1 ? group[0]! : Buffer.concat(group, n);
}

/** The text in pieces of about `size` UTF-16 units, never splitting a surrogate pair (w6381). */
export function* textPieces(text: string, size = WRITE_PIECE_CHARS): Generator<string> {
  for (let i = 0; i < text.length; ) {
    let end = Math.min(text.length, i + size);
    const last = text.charCodeAt(end - 1);
    // The pair goes whole into this piece or the next; a piece of one unit holds the whole pair.
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end += end - 1 > i ? -1 : 1;
    yield text.slice(i, end);
    i = end;
  }
}

/**
 * The same, off the main thread and in the order of its writes: every step runs in the write lane (w11167, server/writeLane.ts; the
 * rename and the older versions ran on the main thread before, and a stalled disk held it there). `stillWanted` is asked once the
 * data is written: false (a newer version was written meanwhile) drops this one. A synchronous write of the file waits for the
 * steps already asked, so an older one never lands over it. A refused rename throws, and the caller writes again later. Returns
 * whether it was committed.
 */
export async function writeFileDurableAsync(file: string, data: string | Buffer | readonly (string | Buffer)[], o: DurableOptions & { stillWanted?: () => boolean } = {}): Promise<boolean> {
  const tmp = `${file}.async.tmp`;
  // A big text goes in pieces (w6381): encoding all of it at once held the event loop 0.4 s (stall profile 2026-11-27
  // 10:47Z: utf8Write under writeFileDurableAsync). Each piece is written whole before the next is made.
  // w10825: when callers supply pre-encoded Buffer pieces (cached unchanged items), gather into ~1 MB Buffer chunks directly.
  const body: Iterable<string | Buffer> =
    typeof data === 'string' ? (data ? textPieces(data) : ['']) : Buffer.isBuffer(data) ? [data] : data.some((x) => Buffer.isBuffer(x)) ? joinedBufferPieces(data) : joinedPieces(data as readonly string[]);
  try {
    let first = true;
    for (const p of body) {
      // A view of a bigger buffer would be sent to the thread with all of it.
      await fileWrites.run(file, 'piece', tmp, typeof p === 'string' || p.byteLength === p.buffer.byteLength ? p : new Uint8Array(p), first, o.mode ?? 0o666);
      first = false;
    }
    if (first) await fileWrites.run(file, 'piece', tmp, '', true, o.mode ?? 0o666);
  } catch (e) {
    void fileWrites.run(file, 'dropPieces', tmp).catch(() => undefined);
    throw e;
  }
  const { stillWanted, ...how } = o;
  if (stillWanted && !stillWanted()) {
    await fileWrites.run(file, 'dropPieces', tmp);
    return false;
  }
  await fileWrites.run(file, 'commitPieces', file, tmp, how);
  return true;
}

// ------------------------------------------------------------------------------------------------ loading

/** A schema check: why the parsed value is not a sane version of this file, or undefined when it is. */
export type Check = (v: unknown) => string | undefined;

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const checkObject: Check = (v) => (isObject(v) ? undefined : 'not a JSON object');
export const checkArray: Check = (v) => (Array.isArray(v) ? undefined : 'not a JSON list');
export const checkStringMap: Check = (v) => (isObject(v) && Object.values(v).every((x) => typeof x === 'string') ? undefined : 'not a map of strings');

type Read = { ok: true; value: unknown; text: string; missing?: undefined } | { ok: false; problem: string; missing?: boolean; locked?: boolean };

/** Errors of a file held by another program, or of a computer short of something; any other (EIO: a bad sector) is damage. */
const HELD = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM']);

/** The file is there and could not be read now (a lock, its access): nothing says that it is damaged. */
export class UnreadableNow extends Error {}

function readCandidate(p: string, check: Check | undefined): Read {
  let buf: Buffer;
  try {
    buf = retrySync(() => fs.readFileSync(p), 4, 100);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { ok: false, problem: 'missing', missing: true } : { ok: false, problem: `unreadable (${code ?? (e as Error).message})`, locked: HELD.has(code ?? '') };
  }
  if (!buf.length) return { ok: false, problem: 'empty (0 bytes)' };
  if (!buf.some((b) => b !== 0)) return { ok: false, problem: `all zero bytes (${buf.length} bytes)` };
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    const zeros = buf.indexOf(0);
    return { ok: false, problem: zeros >= 0 ? `partly written (zero bytes from byte ${zeros} of ${buf.length})` : `cut off or garbled (${(e as Error).message})` };
  }
  const bad = check?.(value);
  return bad ? { ok: false, problem: `not a sane version of this file (${bad})` } : { ok: true, value, text };
}

function moveAside(p: string): string | undefined {
  const to = asidePath(p);
  try {
    retrySync(() => fs.renameSync(p, to));
    return to;
  } catch {
    try {
      // cannot move it (held open): keep a copy at least
      fs.copyFileSync(p, to);
      return to;
    } catch {
      return undefined;
    }
  }
}

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

/**
 * Load a JSON data file, healing it when it is damaged. Tries the file, then its versions .1, .2, ... and `extra` (an
 * older scheme's backup, such as config.json.prev), newest first, and takes the first that parses and passes `check`.
 * A damaged candidate is moved aside (never deleted) and the good version is written back in place, so the next load
 * is normal. Every recovery is logged loudly and kept in dataRecoveries for the restart summary.
 * Returns undefined when there is no file at all (a first start) or when nothing good is left (then it starts empty,
 * and the recovery says so).
 * `strict` (w11545): one that is there and cannot be read now throws UnreadableNow and stays where it is, for the caller to
 * try again: an older version is only for a damaged one.
 */
export function readJsonDurable<T>(file: string, o: { check?: Check; generations?: number; extra?: string[]; mode?: number; inPlace?: boolean; strict?: boolean } = {}): T | undefined {
  // w11167: what this process asked to save is what it loads, on disk already or not.
  const asked = fileWrites.pending(file)?.whole;
  if (asked) {
    const value: unknown = JSON.parse(asked);
    if (!o.check?.(value)) return value as T;
  }
  if (fileWrites.busy(file)) fileWrites.settleFileSync(file);
  const first = readCandidate(file, o.check);
  if (first.ok) return first.value as T;
  if (o.strict && first.locked) throw new UnreadableNow(`${path.basename(file)} is ${first.problem}`);
  const candidates = [...Array.from({ length: o.generations ?? DEFAULT_GENERATIONS }, (_, i) => generationPath(file, i + 1)), ...(o.extra ?? [])];
  if (first.missing && !candidates.some((c) => fs.existsSync(c))) return undefined;

  const rec: DataRecovery = { file, problem: first.problem, damagedTime: iso(mtimeOf(file)) };
  if (!first.missing) rec.movedTo = moveAside(file);
  const skipped: string[] = [];
  for (const c of candidates) {
    const r = readCandidate(c, o.check);
    if (r.missing) continue;
    if (!r.ok && o.strict && r.locked) throw new UnreadableNow(`${path.basename(c)} is ${r.problem}`);
    if (!r.ok) {
      const to = moveAside(c);
      skipped.push(`${path.basename(c)} ${r.problem}${to ? ` (kept as ${path.basename(to)})` : ''}`);
      continue;
    }
    rec.from = c;
    rec.fromTime = iso(mtimeOf(c));
    try {
      writeFileDurable(file, r.text, { generations: 0, mode: o.mode, inPlace: o.inPlace });
    } catch (e) {
      console.error(`durable: restored ${path.basename(file)} from ${path.basename(c)} in memory, but could not write it back: ${(e as Error).message}`);
    }
    recordRecovery(rec, skipped);
    return r.value as T;
  }
  recordRecovery(rec, skipped);
  return undefined;
}

const cachedReads = new Map<string, { key: string; value: unknown }>();

/**
 * readJsonDurable, but a file unchanged since the last read (fileKey) is not read and parsed again (w8913, S2a review L7:
 * the hub reads users.json and projects.json for every request it proxies to a cell). Each call gets its own copy, so a
 * caller may change what it gets. A write by another process (fffctl) changes the file's stat, so it is read again.
 */
export function readJsonCached<T>(file: string, o: Parameters<typeof readJsonDurable>[1] = {}): T | undefined {
  const before = fileKey(file);
  const hit = cachedReads.get(file);
  if (hit && hit.key === before) return structuredClone(hit.value) as T | undefined;
  const value = readJsonDurable<T>(file, o);
  // Kept only when nothing wrote the file while it was read: else the next call reads it again. (In the portal the key may be a
  // second old, never newer than what was read: the next look then reads it once more.)
  if (fileKey(file) === before) cachedReads.set(file, { key: before, value: structuredClone(value) });
  else cachedReads.delete(file);
  return value;
}

/** One line on a recovery, for logs and the restart summary. */
export function describeRecovery(r: DataRecovery): string {
  const name = r.label ?? path.basename(r.file);
  const kept = r.movedTo ? ` The damaged file is kept as ${r.movedTo}.` : '';
  if (!r.from) return `${name} was ${r.problem} and no good earlier version was left: started it EMPTY.${kept}`;
  const gap = r.fromTime && r.damagedTime ? Date.parse(r.damagedTime) - Date.parse(r.fromTime) : undefined;
  const lost = gap === undefined ? '' : gap <= 0 ? ' (nothing newer was lost)' : ` (up to ${fmtGap(gap)} of changes before the crash are lost)`;
  return `${name} was ${r.problem}; restored the version saved at ${r.fromTime ?? '?'} (${r.label ? r.from : path.basename(r.from)})${r.damagedTime ? `, last written ${r.damagedTime}` : ''}${lost}.${kept}`;
}

export function fmtGap(ms: number): string {
  if (ms < 1000) return 'under a second';
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
}

/** Keep a recovery for the restart summary, and say it loudly in the log. */
export function recordRecovery(rec: DataRecovery, skipped: string[] = []) {
  dataRecoveries.push(rec);
  console.error(`\n!!!!!!!! DATA RECOVERY: ${describeRecovery(rec)}${skipped.length ? ` Also damaged: ${skipped.join('; ')}.` : ''}\n`);
}

// ------------------------------------------------------------------------------------------------ background saves

export interface SnapshotOptions extends DurableOptions {
  /** A write starts at most this long after the first change of a burst. */
  delayMs: number;
  /** And never sooner than this after the previous one started, however busy. */
  intervalMs: number;
  /** For log lines. */
  label: string;
}

/** How long one slice of stringifyObjectSliced may hold the event loop. */
export const STRINGIFY_SLICE_MS = 25;

/**
 * w10825: each background save writes this share (1 in N) of its cached records afresh, by turns, so a record changed in
 * place without putWork/putSession is right on disk again within N saves, not only at the next clean stop.
 */
export const REFRESH_EVERY = 16;

/** An array index key ("0" .. "4294967294"): JSON.stringify puts these first, ascending, then the rest as inserted. */
const indexKey = (k: string) => /^(0|[1-9]\d*)$/.test(k) && Number(k) < 4294967295;

/**
 * JSON.stringify of the object these entries make (`Object.fromEntries(entries.map(([k, v]) => [k, value(v)]))`), byte for byte,
 * one value at a time: the event loop runs every sliceMs (w3855). spend.json's one-go serialize held the portal 1.0-2.2 s six
 * times in the 13 minutes after the f4c644f restart (2026-11-09 16:54-17:04 UTC, its stall profiles: spend.ts persisted and
 * JSON.stringify). A value changed between slices is written as it is then; each value is whole.
 */
export async function stringifyObjectSliced<T>(entries: [string, T][], value: (v: T) => unknown, sliceMs = STRINGIFY_SLICE_MS): Promise<string> {
  const idx = entries.filter(([k]) => indexKey(k));
  const ordered = idx.length ? [...idx.sort((a, b) => Number(a[0]) - Number(b[0])), ...entries.filter(([k]) => !indexKey(k))] : entries;
  const out: string[] = [];
  let start = performance.now();
  for (const [k, v] of ordered) {
    const j = JSON.stringify(value(v));
    if (j !== undefined) out.push(`${JSON.stringify(k)}:${j}`);
    if (performance.now() - start >= sliceMs) {
      await new Promise((r) => setImmediate(r));
      start = performance.now();
    }
  }
  return `{${out.join(',')}}`;
}

/** A plain object or array JSON.stringify writes member by member (no toJSON, not a Date, Map or boxed value). */
const descends = (v: unknown): v is object => {
  if (typeof v !== 'object' || v === null) return false;
  if (Array.isArray(v)) return true;
  const proto = Object.getPrototypeOf(v);
  return (proto === Object.prototype || proto === null) && typeof (v as { toJSON?: unknown }).toJSON !== 'function';
};

/**
 * `JSON.stringify(value, null, 2)`, byte for byte, in slices: the event loop runs every sliceMs (w6381). state.json's and
 * work.json's one-go pretty serialize held the portal 0.5-1.7 s every few seconds after the 0966c33 restart (stall
 * profiles 2026-11-27 10:42-10:52Z: Store.stateFile and Store.workFile's SnapshotFile). It walks plain objects and arrays
 * `depth` levels down (the snapshot, then its lists) and writes each value there (a session, a request) in one go with
 * JSON.stringify, indented where it sits (a JSON text has no raw newline inside a string, so the indent goes after each
 * newline). It may yield only between two such values, so each is whole as it was at one moment; one changed meanwhile
 * is written as it is then. The one difference: a toJSON below the top is called with key "" (Date's ignores it). Throws
 * where JSON.stringify would (a cycle, a BigInt).
 */
export async function stringifyPrettySliced(value: unknown, sliceMs = STRINGIFY_SLICE_MS, depth = 2): Promise<string> {
  return (await stringifyPrettyPieces(value, sliceMs, depth)).join('');
}

/**
 * stringifyPrettySliced's text as the pieces it is made of, in order, never joined (w6381): writeFileDurableAsync writes them
 * as they are, so a 70 MB work.json is never one string on the main thread (its join alone held the loop 70 ms in
 * scripts/bench-loop-blocks.ts).
 */
/** Pretty-print one value indented by `pad` (the leaf format of stringifyPrettyPieces, w10825). */
export function prettyLeaf(v: unknown, pad: string): string | undefined {
  const j = JSON.stringify(v, null, 2);
  return j === undefined || !pad || !j.includes('\n') ? j : j.replace(/\n/g, `\n${pad}`);
}

export async function stringifyPrettyPieces(value: unknown, sliceMs = STRINGIFY_SLICE_MS, depth = 2): Promise<string[]> {
  let start = performance.now();
  const out: string[] = [];
  const leaf = prettyLeaf;
  const walk = async (v: object, pad: string, level: number): Promise<void> => {
    const inner = `${pad}  `;
    const arr = Array.isArray(v);
    const [open, close] = arr ? ['[', ']'] : ['{', '}'];
    let n = 0;
    for (const k of arr ? (v as unknown[]).keys() : Object.keys(v)) {
      if (performance.now() - start >= sliceMs) {
        await new Promise((r) => setImmediate(r));
        start = performance.now();
      }
      const x = (v as Record<string | number, unknown>)[k];
      const deeper = level + 1 < depth && descends(x);
      const j = deeper ? '' : leaf(x, inner);
      if (j === undefined && !arr) continue;
      out.push(`${n++ ? ',' : open}\n${inner}${arr ? '' : `${JSON.stringify(k)}: `}`);
      if (deeper) await walk(x as object, inner, level + 1);
      else out.push(j ?? 'null');
    }
    out.push(n ? `\n${pad}${close}` : `${open}${close}`);
  };
  if (depth < 1 || !descends(value)) out.push(leaf(value, '') as string);
  else await walk(value, '', 0);
  return out;
}

/**
 * One JSON file saved in the background. Changes are coalesced: a write starts at most delayMs after the first change
 * (a steady stream of changes can no longer postpone it, as the old trailing debounce did) and at most once per
 * intervalMs. The snapshot is serialized on the main thread, in slices when the file gives serializeAsync (w3855); the
 * write and the fsync run off it. A crash loses at most about delayMs..intervalMs plus the write's own time.
 */
export class SnapshotFile {
  private timer?: NodeJS.Timeout;
  private writing = false;
  private dirty = false;
  private version = 0;
  private committed = 0;
  private lastStart = 0;
  private failures = 0;
  /** changedNow: the next write starts without waiting (w2044). */
  private urgent = false;
  /** savedNow's callers, woken after each write. */
  private waiting: (() => void)[] = [];
  /** The last background write, for tests and shutdown. */
  private inFlight: Promise<void> = Promise.resolve();
  readonly file: string;
  private readonly serialize: () => string;
  private readonly o: SnapshotOptions;
  /** The same text built in slices, for the background write (w3855); flushSync still uses serialize. */
  private readonly serializeAsync?: () => Promise<string | Buffer | readonly (string | Buffer)[]>;

  constructor(file: string, serialize: () => string, o: SnapshotOptions, serializeAsync?: () => Promise<string | Buffer | readonly (string | Buffer)[]>) {
    this.file = file;
    this.serialize = serialize;
    this.o = o;
    this.serializeAsync = serializeAsync;
  }

  /** Something in the snapshot changed. */
  changed() {
    this.dirty = true;
    this.schedule();
  }

  /**
   * Something worth keeping across a crash changed (w2044: a turn opening or ending): a background write starts now, past
   * the delay and the interval, instead of flushSync's write and fsync on the main thread (0.8-1.2 s portal blocks on
   * 2026-10-24). A write in flight is followed by another at once.
   */
  changedNow() {
    this.dirty = true;
    this.urgent = true;
    if (this.timer && !this.writing) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.schedule();
  }

  /**
   * changedNow, and resolves once the snapshot as it is now is on disk: true, or false when that write failed (it is retried in
   * the background). For a caller whose next step must not come before the save, off the main thread (w11167).
   */
  async savedNow(): Promise<boolean> {
    const before = this.version;
    this.changedNow();
    while (this.committed <= before) {
      if (!this.dirty && !this.writing) return false; // its folder is gone
      if (this.version > before && !this.writing) return false;
      this.timer?.ref();
      await new Promise<void>((r) => this.waiting.push(r));
    }
    return true;
  }

  private wake() {
    for (const r of this.waiting.splice(0)) r();
  }

  get pending() {
    return this.dirty || this.writing;
  }

  private schedule() {
    if (this.timer || this.writing || !this.dirty) return;
    const backoff = this.failures ? Math.min(30_000, 500 * 2 ** this.failures) : 0;
    const wait = this.urgent && !this.failures ? 0 : Math.max(this.o.delayMs, this.lastStart + this.o.intervalMs - Date.now(), backoff);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.inFlight = this.writeInBackground();
    }, wait);
    this.timer.unref();
  }

  private async writeInBackground() {
    if (!this.dirty) return;
    this.dirty = false;
    this.urgent = false;
    this.writing = true;
    this.lastStart = Date.now();
    const v = ++this.version;
    try {
      const text = this.serializeAsync ? await this.serializeAsync() : this.serialize();
      if (await writeFileDurableAsync(this.file, text, { ...this.o, stillWanted: () => v > this.committed })) this.committed = v;
      this.failures = 0;
    } catch (e) {
      const dir = await fileWrites.run(this.file, 'exists', path.dirname(this.file)).catch(() => true);
      // Not when the stop's write came in between: the file has it.
      if (v > this.committed) this.failed(e, !dir);
    } finally {
      this.writing = false;
      this.schedule();
      this.wake();
    }
  }

  private failed(e: unknown, gone: boolean) {
    // The folder is gone (a test's temp folder, or the data drive): nothing to retry into.
    if (gone) {
      this.dirty = false;
      return;
    }
    this.dirty = true;
    this.failures++;
    console.warn(`${this.o.label} save failed, retrying:`, (e as Error).message);
  }

  /** Write now, on the main thread (shutdown, tests). Supersedes a background write still in flight. */
  flushSync() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const v = ++this.version;
    try {
      writeFileDurable(this.file, this.serialize(), this.o);
      this.committed = v;
      this.dirty = false;
      this.failures = 0;
    } catch (e) {
      this.failed(e, !fs.existsSync(path.dirname(this.file)));
      this.schedule();
    }
    this.wake();
  }

  /** Resolves once no background write is running or due (tests). */
  async idle() {
    while (this.timer || this.writing) {
      await this.inFlight;
      if (this.timer) await new Promise((r) => setTimeout(r, 10));
    }
  }
}
