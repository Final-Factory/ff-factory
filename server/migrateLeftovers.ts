// w11650: what BEAST's move into this VM (October 2026, scripts/fff-migrate.ts) left in <root>/migrate/stage: the raw copy of
// BEAST's data it pulled. A cut-over never removes it. This compares every file of it with what the portals hold now, and
// removes that one folder, only for the state of it a person has seen the comparison of.
//
//   node server/migrateLeftovers.ts <root> [--all]                          compares, writes nothing
//   node server/migrateLeftovers.ts <root> --remove --by LOGIN --seen ID [--lose N | --archive N] [--unused M]
//
// --archive keeps the N files that are only in the stage, in <root>/data/archive/beast-move-<ID>, before it removes the stage.
// A file counts as held only when that is shown; in doubt it is `only`, so --archive keeps it. --unused says that the M pictures
// and attachments nothing used for 30 days and nothing names (server/leftoversUnused.ts) go for good.
// It prints paths, sizes, dates, counts and record ids: never a file's text, and of a file that holds secrets only its path.
// The December split's undo data (data/backups, .h4-*) is not read as a portal's own copy: it goes one day too.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PROJECT_ID } from './auth.ts';
import { DELETED_FILE } from './dataGuard.ts';
import { RECOVERED_DIR, lstat as lstatOf, plainSize } from './h4Files.ts';
import { guardDeletes } from './h4KeepSettings.ts';
import { archiveFiles, packedBytes } from './leftoversArchive.ts';
import { candidate, isPacked, ownTimes, Texts, unusedDays, usedBy, type Candidate } from './leftoversUnused.ts';
import { readTombstone } from './mediaRetention.ts';
import { redactSecrets } from './secrets.ts';
import { SECRET_FILES } from './vmMigration.ts';

/** Why a file of the stage needs no keeping; `only` is what nothing explains. */
export const HELD = {
  same: 'the same file (SHA-256) is in a portal now',
  text: 'every line is in a portal\'s file now',
  changed: 'every event is in a portal\'s file now, some with a secret masked since and nothing else changed',
  deleted: 'a portal deleted it by its own rules (old pictures, never a chat or an attachment)',
  tool: 'the move\'s own list of files',
  login: 'an old login file: the portal\'s current one is newer and has every entry it names, or it expired',
  unused: 'only here too, but a picture or an attachment nothing used for the days of the retention rule, and no text of a portal names it',
  only: 'ONLY HERE, or not shown to be anywhere else',
} as const;
export type Held = keyof typeof HELD;

export interface StageFile {
  /** Under the stage, with forward slashes. */
  rel: string;
  bytes: number;
  mtimeMs: number;
  held: Held;
  /** For `only`: what of it no portal has. */
  why?: string;
}

export interface Leftovers {
  stage: string;
  files: StageFile[];
  /** Of the disk: whole blocks, folders included. */
  diskBytes: number;
  /** Reasons not to remove it at all. */
  problems: string[];
  /** What a person should know of the look itself. */
  notes: string[];
  /** Names this state of the folder and what is only in it: --remove takes it. */
  seen: string;
  /** The stage's files that no portal holds any more, of those whose portal files changed since they were read. */
  lost: () => Promise<string[]>;
}

const slash = (p: string) => p.split(path.sep).join('/');
const posix = process.platform !== 'win32';
/** Nothing is there when what is above it is a file, too (Linux fails on that). */
const lstat = (f: string) => {
  try {
    return lstatOf(f);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw e;
  }
};

// ---------------------------------------------------------------- the folder itself

/** The stage's files; anything that is not a plain file or folder of the same disk is a problem. */
function walkStage(root: string, problems: string[]) {
  const stage = path.join(root, 'migrate', 'stage');
  const files: { rel: string; file: string; st: fs.Stats }[] = [];
  let diskBytes = 0;
  const top = lstat(stage);
  if (!top) return { stage, files, diskBytes, there: false };
  const parent = lstat(path.dirname(stage))!;
  if (!top.isDirectory() || !parent.isDirectory() || fs.realpathSync(stage) !== path.join(fs.realpathSync(root), 'migrate', 'stage')) {
    problems.push(`${stage} is not a plain folder at its own path (a link?)`);
    return { stage, files, diskBytes, there: true };
  }
  if (posix) {
    const me = process.geteuid!();
    if (top.uid !== me || parent.uid !== me) problems.push('the stage or its parent is not owned by the account this runs as: another account could change it meanwhile');
    if (top.mode & 0o077 || parent.mode & 0o022) problems.push('another account may write in the stage or its parent');
    if (top.dev !== parent.dev) problems.push('the stage is another disk or volume');
    let mounts = '';
    try {
      mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    } catch {
      // not Linux
    }
    if (mounts.split('\n').some((l) => `${l.split(' ')[4] ?? ''}/`.startsWith(`${stage}/`))) problems.push('something is mounted at or under the stage');
  }
  const go = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const st = fs.lstatSync(file);
      const rel = slash(path.relative(stage, file));
      if (posix) diskBytes += st.blocks * 512;
      else diskBytes += st.size;
      if (st.dev !== top.dev) problems.push(`${rel} is on another disk`);
      else if (st.isDirectory()) go(file);
      else if (st.isFile()) files.push({ rel, file, st });
      else problems.push(`${rel} is not a plain file or folder (a link?)`);
    }
  };
  go(stage);
  return { stage, files, diskBytes, there: true };
}

/** deploy/vm/guest/fff-migrate-h4's REQ_FILE and MARK_FILE. */
const H4_PENDING = ['migrate-h4.request', 'migrate-h4.mutating'];

/** A move or a dry run that may still need it. */
function pending(root: string): string[] {
  const out: string[] = [];
  if (lstat(path.join(root, 'migrate', 'dry-run.json'))) out.push('a dry run of the move is in place (migrate/dry-run.json): end it first');
  if (!fs.readdirSync(path.join(root, 'migrate')).some((n) => /^(before-cutover|report-cut-over)-/.test(n))) out.push('no sign of a cut-over (migrate/before-cutover-*, report-cut-over-*): BEAST\'s move may not be finished');
  for (const n of H4_PENDING) if (lstat(path.join(root, 'data', n))) out.push(`a Final Factory split or rollback is asked for or stopped half way (data/${n})`);
  return out;
}

// ---------------------------------------------------------------- the portals now

/** The main portal's and every cell's own folder; a cell set aside (final-factory.failed-<time>) has no project's name. */
function portals(root: string): string[] {
  const cells = path.join(root, 'projects');
  const own = lstat(cells)?.isDirectory() ? fs.readdirSync(cells).filter((n) => PROJECT_ID.test(n)).map((n) => path.join(cells, n)) : [];
  return [root, ...own].filter((r) => lstat(path.join(r, 'data'))?.isDirectory());
}

/**
 * A name of a copy that a portal overwrites or deletes by itself: an older generation (work.json.3), a rotated log, a backup or
 * its trash, an unfinished or set-aside file, a hidden folder, a packed chat's shortcut. What only such a copy has is as good as gone.
 */
const SHORT_LIVED = /^\.|^(tmp|cache|trash)$|\.(\d+|tmp|prev|bak|backup|old|partial|damaged|before|failed|trash)([.-]|$)|\.tail$/i;

/** The lasting plain files under `dir`, links not followed. */
function* plainFiles(dir: string, skip: ReadonlySet<string>): Generator<{ file: string; size: number }> {
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // gone since
  }
  for (const e of list) {
    const file = path.join(dir, e.name);
    if (skip.has(file) || SHORT_LIVED.test(e.name)) continue;
    if (e.isDirectory()) yield* plainFiles(file, skip);
    else if (e.isFile()) {
      const size = plainSize(file);
      if (size !== undefined) yield { file, size };
    }
  }
}

/** Every plain file under `dir`, links not followed, but programs' packages, git's own files and the split's undo data. A folder that cannot be read is given itself: reading it fails. */
function* everyFile(dir: string, skip: ReadonlySet<string>): Generator<string> {
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') yield dir;
    return;
  }
  for (const e of list) {
    const file = path.join(dir, e.name);
    if (skip.has(file) || e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('.h4-')) continue;
    if (e.isDirectory()) yield* everyFile(file, skip);
    else if (e.isFile()) yield file;
  }
}

/** Folders of data/ that are not a portal's own: the split's undo data and what it recovered, and what --archive kept. */
const NOT_LIVE = ['backups', 'archive', RECOVERED_DIR];

class Live {
  readonly own: string[];
  readonly datas: string[];
  private readonly bySize = new Map<number, string[]>();
  private readonly hashes = new Map<string, { st: fs.Stats; sha: Promise<string | undefined> }>();
  /** The files each answer rests on, as they were before they were read. */
  readonly used = new Map<string, { f: string; st: fs.Stats }[]>();
  /** `<chat>/<file name>` of each picture the data guard deleted. */
  readonly guarded = new Set<string>();
  /** The chat folders of the portals whose data guard may delete old chats: no proof that a chat stays. */
  private readonly deleting = new Set<string>();

  constructor(root: string, sizes: ReadonlySet<number>) {
    const own = (this.own = portals(root));
    this.datas = own.map((r) => path.join(r, 'data'));
    for (const r of own) {
      // Neither `review` (stills are pruned) nor Claude Code's own folder (it deletes old chats) is a lasting copy.
      const chats = path.join(r, 'data', 'transcripts');
      if (guardDeletes(r)) this.deleting.add(chats);
      const skip = new Set([...NOT_LIVE.map((n) => path.join(r, 'data', n)), ...this.deleting]);
      for (const top of ['config', 'data', 'secrets']) {
        for (const { file, size } of plainFiles(path.join(r, top), skip)) {
          if (sizes.has(size)) this.bySize.set(size, [...(this.bySize.get(size) ?? []), file]);
        }
      }
    }
    for (const d of this.datas) for (const p of picturesDeleted(d)) this.guarded.add(p);
  }

  async has(rel: string, size: number, sha: string): Promise<boolean> {
    for (const f of this.bySize.get(size) ?? []) {
      let h = this.hashes.get(f);
      if (!h) {
        const st = lstat(f);
        if (!st) continue;
        this.hashes.set(f, (h = { st, sha: hashStart(f) }));
      }
      if ((await h.sha) === sha) {
        this.used.set(rel, [{ f, st: h.st }]);
        return true;
      }
    }
    return false;
  }

  /** Every file of the portals that may name another one: older copies, and the chats a data guard may delete, too. */
  *texts(): Generator<string> {
    const dirs = new Set<string>();
    const skip = new Set<string>();
    for (const r of this.own) {
      for (const n of NOT_LIVE) skip.add(path.join(r, 'data', n));
      const cfg = readJson(path.join(r, 'config', 'config.json')) as { review?: { root?: unknown }; standingRoot?: unknown; orchestrator?: { memoryRoot?: unknown } } | undefined;
      for (const d of ['config', 'data', 'review', 'agents']) dirs.add(path.join(r, d));
      for (const d of [cfg?.review?.root, cfg?.standingRoot, cfg?.orchestrator?.memoryRoot]) if (typeof d === 'string' && path.isAbsolute(d)) dirs.add(path.resolve(d));
    }
    const inside = (d: string) => [...dirs].some((o) => o !== d && d.startsWith(o + path.sep));
    for (const d of dirs) if (!inside(d)) yield* everyFile(d, skip);
  }

  /** Whether Claude Code's own folder of a portal has this conversation, grown since or not. */
  async conversation(name: string, size: number, sha: string): Promise<boolean> {
    for (const r of this.own) {
      const projects = path.join(r, 'home', '.claude', 'projects');
      if (!lstat(projects)?.isDirectory()) continue;
      for (const d of fs.readdirSync(projects)) {
        const f = path.join(projects, d, name);
        if ((plainSize(f) ?? -1) >= size && (await hashStart(f, size)) === sha) return true;
      }
    }
    return false;
  }

  /** The stage's files whose portal files are not exactly as they were. */
  touched(): string[] {
    return [...this.used].filter(([, l]) => l.some(({ f, st }) => {
      const now = lstat(f);
      return !now?.isFile() || (['ino', 'birthtimeMs', 'size', 'mtimeMs', 'ctimeMs'] as const).some((k) => now[k] !== st[k]);
    })).map(([rel]) => rel);
  }

  /** The files a portal keeps `rel` (under data/) in: itself and packed; with `any`, also those its data guard may delete. */
  versions(rel: string, any = false): string[] {
    const dirs = rel.split('/').slice(0, -1);
    if (NOT_LIVE.includes(dirs[0]) || dirs.some((n) => SHORT_LIVED.test(n))) return [];
    const base = path.posix.basename(rel).replace(/\.gz$/, '');
    return this.datas.flatMap((d) => {
      const dir = path.join(d, path.posix.dirname(rel));
      if (!lstat(dir)?.isDirectory() || (!any && this.deleting.has(path.join(d, rel.split('/')[0])))) return [];
      return fs
        .readdirSync(dir)
        .filter((n) => (n === base || n === `${base}.gz`))
        .map((n) => path.join(dir, n))
        .filter((f) => plainSize(f) !== undefined);
    });
  }
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

/** The pictures the data guard's record says it deleted with their chat. */
function picturesDeleted(data: string): string[] {
  return [`${DELETED_FILE}.1`, DELETED_FILE].flatMap((n) => {
    const file = path.join(data, n);
    if (plainSize(file) === undefined) return [];
    return fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
      try {
        const d = JSON.parse(line) as { id?: unknown; pictures?: unknown };
        return typeof d.id === 'string' && Array.isArray(d.pictures) ? d.pictures.map((p) => `${String(d.id)}/${String(p)}`) : [];
      } catch {
        return []; // an empty or a torn line
      }
    });
  });
}

// ---------------------------------------------------------------- one file against another

function open(file: string, packed = file.endsWith('.gz')): NodeJS.ReadableStream & AsyncIterable<Buffer> {
  const raw = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  if (!packed) return raw as never;
  const z = zlib.createGunzip({ chunkSize: 1 << 20 });
  raw.on('error', (e) => z.destroy(e));
  z.on('close', () => raw.destroy()); // a reader that stops early closes the file too
  return raw.pipe(z) as never;
}

/** The SHA-256 of a file (as it is), or of the first `bytes` of its unpacked text; undefined when it is shorter or unreadable. */
async function hashStart(file: string, bytes?: number): Promise<string | undefined> {
  const h = createHash('sha256');
  let left = bytes ?? Infinity;
  try {
    for await (const b of bytes === undefined ? fs.createReadStream(file, { highWaterMark: 1 << 20 }) : open(file)) {
      const part = (b as Buffer).subarray(0, left);
      h.update(part);
      left -= part.length;
      if (left <= 0) break;
    }
  } catch {
    return undefined;
  }
  return bytes !== undefined && left > 0 ? undefined : h.digest('hex');
}

/** A file's lines, unpacked; the last one may lack its line end. */
async function* linesOf(file: string): AsyncGenerator<{ line: Buffer }> {
  let held: Buffer[] = [];
  for await (const chunk of open(file)) {
    let from = 0;
    for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, from)) {
      const end = chunk.subarray(from, nl);
      yield { line: held.length ? Buffer.concat([...held, end]) : end };
      held = [];
      from = nl + 1;
    }
    if (from < chunk.length) held.push(Buffer.from(chunk.subarray(from)));
  }
  if (held.length) yield { line: Buffer.concat(held) };
}

const lineHash = (b: Buffer) => createHash('sha1').update(b).digest('base64');
/** What names an event whatever its text says now: a portal event's number, time and kind, or Claude Code's uuid. */
function eventKey(b: Buffer): string | undefined {
  try {
    const e = JSON.parse(b.toString('utf8')) as { seq?: unknown; t?: unknown; kind?: unknown; uuid?: unknown };
    if (typeof e?.seq === 'number' && typeof e.t === 'string') return `${e.seq}|${e.t}|${String(e.kind)}`;
    if (typeof e?.uuid === 'string') return e.uuid;
  } catch {
    // not an event
  }
  return undefined;
}

/** Whether `now` is `was` with secrets masked (server/secrets.ts) and not one other character changed; false in doubt. */
export function onlyMasked(was: string, now: string): boolean {
  // The masks (odd places) and what is around them.
  const all = now.split(/(\[redacted[^\][\n]{0,80}\])/);
  const masks = all.filter((_, i) => i % 2);
  const [first, ...rest] = all.filter((_, i) => !(i % 2));
  if (!rest.length || !was.startsWith(first)) return false;
  let at = first.length;
  for (const [i, part] of rest.entries()) {
    const next = i === rest.length - 1 ? was.length - part.length : was.indexOf(part, at + 1);
    // A mask names the last four characters it stands for (a short secret's does not: in doubt). A secret has no blank, no
    // quote, no escape and no letter beyond ASCII in it, so it hides no words.
    const end = / …([!-~]{4})\]$/.exec(masks[i])?.[1];
    const gap = was.slice(at, next);
    if (next <= at || !end || !gap.endsWith(end) || !was.startsWith(part, next) || !/^[!#-[\]-~]{4,2000}$/.test(gap)) return false;
    at = next + part.length;
  }
  return true;
}

/** The first line of a tail file (server/store.ts writeTailFile), which is about the file and no line of the chat. */
function isTailHeader(b: Buffer): boolean {
  try {
    const h = JSON.parse(b.toString('utf8')) as { of?: unknown; whole?: unknown };
    return typeof h?.of === 'number' && typeof h.whole === 'boolean' && Object.keys(h).length === 2;
  } catch {
    return false;
  }
}

/** A text whose order says something, unlike events with their number and time. */
const NOTE = /\.(md|txt)(\.\d+)?(\.gz)?$/;
/** How much of the lines no portal has is kept in memory to look for a masked secret in; what is beyond it counts as missing. */
const LOST_BYTES = 64e6;

/** Whether the live files together have every line of `file`; `missing` counts the lines they do not. */
async function compareText(file: string, live: string[], size: number, sha: string): Promise<{ held: 'text' | 'changed' } | { missing: number; of: number }> {
  if (!file.endsWith('.gz')) {
    for (const f of live) if ((await hashStart(f, size)) === sha) return { held: 'text' };
  }
  const have = new Set<string>();
  const each = async (fn: (line: Buffer) => void) => {
    for (const f of live) {
      try {
        for await (const { line } of linesOf(f)) fn(line);
      } catch {
        // gone or cut short: what it gave counts
      }
    }
  };
  await each((line) => have.add(lineHash(line)));
  let of = 0;
  let missing = 0;
  const lost = new Map<string, string[]>();
  let first = true;
  let kept = 0;
  for await (const { line } of linesOf(file)) {
    const header = first && file.endsWith('.tail') && isTailHeader(line);
    first = false;
    if (!line.length || header) continue;
    of++;
    if (have.has(lineHash(line))) continue;
    missing++;
    const key = eventKey(line);
    if (key !== undefined && (kept += line.length) <= LOST_BYTES) lost.set(key, [...(lost.get(key) ?? []), line.toString('utf8')]);
  }
  if (!missing) return NOTE.test(file) ? { missing, of } : { held: 'text' };
  if (lost.size) {
    await each((line) => {
      const key = eventKey(line);
      const was = key === undefined ? undefined : lost.get(key);
      if (!was?.length) return;
      const now = line.toString('utf8');
      const left = was.filter((w) => !onlyMasked(w, now));
      missing -= was.length - left.length;
      lost.set(key!, left);
    });
  }
  return missing ? { missing, of } : { held: 'changed' };
}

/** The records in a JSON file, by where they are and their id: `items/w12`, `sessions/<id>`, `loginDays/2026-10-01`. */
export function recordsIn(v: unknown): Set<string> {
  const out = new Set<string>();
  const list = (at: string, a: unknown[]) => {
    for (const x of a) {
      const id = x && typeof x === 'object' ? ((x as { id?: unknown }).id ?? (x as { at?: unknown }).at) : undefined; // a bare text may be anything: only its hash
      out.add(`${at}${typeof id === 'string' || typeof id === 'number' ? id : `#${createHash('sha1').update(JSON.stringify(x) ?? '').digest('hex').slice(0, 12)}`}`);
    }
  };
  if (Array.isArray(v)) list('', v);
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (Array.isArray(x)) list(`${k}/`, x);
      else if (x && typeof x === 'object') for (const s of Object.keys(x)) out.add(`${k}/${s}`);
      else out.add(k);
    }
  }
  return out;
}

// ---------------------------------------------------------------- the login files

/** The settings in a config by their place (`fff/url`), never their value; an empty one is none. A list's entry goes by its id or its hash. */
function settingsIn(v: unknown, at = ''): string[] {
  if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return [];
  if (typeof v !== 'object') return [at];
  if (Array.isArray(v)) {
    return v.flatMap((x) => {
      const id = isMap(x) ? [x.id, x.name, x.username].find((n) => typeof n === 'string' && n) : undefined;
      return settingsIn(x, `${at}/${id === undefined ? createHash('sha256').update(JSON.stringify(x)).digest('hex') : JSON.stringify(id)}`);
    });
  }
  return Object.entries(v).flatMap(([k, x]) => settingsIn(x, `${at}/${JSON.stringify(k)}`));
}
/** Each entry's name; undefined when one has none: then nothing can be said of the file. */
const names = (v: unknown, key: string) => {
  if (!Array.isArray(v)) return undefined;
  const out = v.map((x) => (x as Record<string, unknown> | null)?.[key]);
  return out.every((n): n is string => typeof n === 'string' && n !== '') ? out : undefined;
};
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** What a login file has entries for, by a name that is no secret; undefined when it is not such a file. `now`: expired ones are none. */
const LOGIN_ENTRIES: Record<string, (v: unknown, now: number) => string[] | undefined> = {
  'config.json': (v) => (isMap(v) ? settingsIn(v) : undefined),
  'users.json': (v) => names(v, 'username'),
  'api-keys.json': (v) => names(v, 'name'),
  // `next:` and `was:` are a deploy's, not a machine's (server/machineTokens.ts).
  'machine-tokens.json': (v) => (isMap(v) ? Object.keys(v).filter((k) => !k.includes(':')) : undefined),
  'push-subscriptions.json': (v) => names(v, 'endpoint'),
  'outside-watch.json': (v) => (isMap(v) ? Object.keys(v) : undefined),
  // A session has no name but its own key: a copy is superseded when all of them expired.
  'auth-sessions.json': (v, now) => (isMap(v) ? Object.entries(v).filter(([, s]) => !(Number((s as { expires?: unknown } | null)?.expires) <= now)).map(([k]) => k) : undefined),
};

/**
 * Whether the main portal's current file supersedes this copy of a login file: it is whole, written later, and it or the
 * same file of a cell has an entry for each of the copy's. Answers why not, in counts only.
 */
function loginKept(file: string, st: fs.Stats, name: string, root: string, datas: string[], now: number): string | undefined {
  const entries = LOGIN_ENTRIES[name];
  if (!entries) return 'nothing here can tell whether it is superseded';
  const place = (data: string) => (name === 'config.json' ? path.join(path.dirname(data), 'config', name) : path.join(data, name));
  const main = place(path.join(root, 'data'));
  const current = lstat(main);
  if (!current?.isFile() || !entries(readJson(main), now)) return 'the portal has no such file of its own now';
  if (current.mtimeMs <= st.mtimeMs) return 'the portal\'s own is not newer';
  const old = entries(readJson(file), now);
  if (!old) return 'it is not whole';
  const have = new Set(datas.flatMap((d) => (lstat(place(d))?.isFile() ? (entries(readJson(place(d)), now) ?? []) : [])));
  const lost = old.filter((e) => !have.has(e)).length;
  return lost ? `${lost} of its ${old.length} entries are in no portal's file now` : undefined;
}

// ---------------------------------------------------------------- the comparison

const TEXT = /\.(jsonl|log|md|txt|ndjson)(\.\d+)?(\.gz)?$/;
const JSON_FILE = /^(.*\.json)(\.[\w.-]+)?$/;
const ID = String.raw`w\d+|[0-9a-f][0-9a-f-]{5,63}|att_[\w-]{1,64}|\d{4}-\d\d-\d\d(T[\d:.]+Z)?|\d{1,16}|#[0-9a-f]{12}`;
const KEY = '[a-z][A-Za-z]{0,30}';
/** A record's id as it may be printed: only what has an id's shape, or a key's name in the file; a name or a text may be a secret. */
const shown = (r: string, inList: boolean) => (new RegExp(inList ? `^(${ID})$` : `^${KEY}(/(${ID}))?$`).test(r) && redactSecrets(r) === r ? r : '(an id not shown)');

export async function compareLeftovers(rootArg: string, now = Date.now()): Promise<Leftovers | undefined> {
  const root = path.resolve(rootArg);
  const problems: string[] = [];
  const { stage, files: found, diskBytes, there } = walkStage(root, problems);
  if (!there) return undefined;
  problems.push(...pending(root));
  const sizes = new Set(found.map((f) => f.st.size));
  let live = new Live(root, sizes);
  if (!live.datas.some((d) => path.resolve(d) === path.join(root, 'data'))) problems.push('the main portal has no data folder: nothing to compare with');
  if (!lstat(path.join(root, 'projects', 'final-factory', 'data'))?.isDirectory()) problems.push('Final Factory\'s own portal has no data folder here: nothing to compare with');

  for (const n of lstat(path.join(root, 'projects'))?.isDirectory() ? fs.readdirSync(path.join(root, 'projects')) : []) {
    const own = lstat(path.join(root, 'projects', n));
    if (own?.isSymbolicLink() || (own?.isDirectory() && lstat(path.join(root, 'projects', n, 'data'))?.isSymbolicLink())) problems.push(`projects/${n} is a link, or its data folder is: it is not compared with`);
  }
  const liveRecords = new Map<string, Set<string>>();
  const recordsNow = (rel: string) => {
    let s = liveRecords.get(rel);
    if (!s) {
      s = new Set(live.datas.flatMap((d) => [...recordsIn(readJson(path.join(d, rel)))]));
      liveRecords.set(rel, s);
    }
    return s;
  };
  const secret = new Set(SECRET_FILES.map((f) => `beast/${f.replace(/^config\//, '')}`));

  const textIn = async (rel: string, file: string, now: string[], size: number, sha: string): Promise<{ held: Held; why?: string }> => {
    try {
      const before = now.map((f) => ({ f, st: lstat(f) }));
      const c = await compareText(file, now, size, sha);
      if ('held' in c) live.used.set(rel, before.flatMap(({ f, st }) => (st ? [{ f, st }] : [])));
      if ('missing' in c && !c.missing) return { held: 'only', why: 'its lines are in no portal\'s file in this order' };
      return 'held' in c ? c : { held: 'only', why: `${c.missing} of ${c.of} lines` };
    } catch {
      return { held: 'only', why: 'it cannot be unpacked' };
    }
  };

  const texts = new Texts();
  const attachmentsThen = readJson(path.join(stage, 'beast', 'data', 'attachments', 'index.json'));
  const judge = async (rel: string, file: string, st: fs.Stats): Promise<{ held: Held; why?: string; candidate?: Candidate }> => {
    if (/^(beast|claude)\.manifest\.json$/.test(rel)) return { held: 'tool' };
    const sha = await hashStart(file);
    if (sha === undefined) return { held: 'only', why: 'it cannot be read' };
    if (await live.has(rel, st.size, sha)) return { held: 'same' };
    // Its text is not looked into, so that nothing of it can be printed.
    const login = rel.replace(/(\.json)\..*$/, '$1');
    if (secret.has(login) || login.startsWith('beast/data/password-link')) {
      const why = loginKept(file, st, path.posix.basename(login), root, live.datas, now);
      return why === undefined ? { held: 'login' } : { held: 'only', why: `it may hold secrets: ${why}` };
    }

    const conversation = /^claude\/[^/]+\/([^/]+\.jsonl)$/.exec(rel)?.[1];
    if (conversation && (await live.conversation(conversation, st.size, sha))) {
      return { held: 'only', why: 'the portal\'s Claude Code folder has all of it, as the start of the same conversation; that folder is no lasting copy' };
    }
    if (!rel.startsWith('beast/data/')) return { held: 'only', why: 'no portal has it' };
    const data = rel.slice('beast/data/'.length);
    const [top, second] = data.split('/');

    if (live.datas.some((d) => Object.hasOwn(readTombstone(path.join(d, path.posix.dirname(data))), path.posix.basename(data)))) return { held: 'deleted' };
    if (top === 'uploads' && live.guarded.has(data.slice('uploads/'.length)) && !live.versions(`transcripts/${second}.jsonl`, true).length) return { held: 'deleted' };

    // A tail file holds the last lines of its chat, and the packed chat beside it may be damaged or gone.
    const text = data.replace(/\.gz\.tail$/, '');
    if (TEXT.test(text)) {
      const name = text.replace(/(\.\d+)?(\.gz)?$/, '');
      const now = live.versions(name);
      if (now.length) return textIn(rel, file, now, st.size, sha);
      return { held: 'only', why: live.versions(name, true).length ? 'a portal has this chat and may delete it by age (dataGuard.deleteChats is true there)' : 'no portal has it' };
    }
    const json = JSON_FILE.exec(data)?.[1];
    if (json && live.datas.some((d) => plainSize(path.join(d, json)) !== undefined)) {
      const v = readJson(file);
      if (v === undefined) return { held: 'only', why: 'it is not whole JSON' };
      const have = recordsNow(json);
      const gone = [...recordsIn(v)].filter((r) => !have.has(r));
      // Ids alone do not show that a record's text is the same.
      return { held: 'only', why: gone.length ? `${gone.length} records: ${gone.map((r) => shown(r, Array.isArray(v))).join(', ')}` : 'an older version: a portal has every record it names, their text was not compared' };
    }
    const c = candidate(rel, st, sha, attachmentsThen);
    if (typeof c === 'string') return { held: 'only', why: `no portal has it, and ${c}` };
    return { held: 'only', why: 'no portal has it', ...(c && { candidate: c }) };
  };

  /** Each file on its own, and then, of the pictures and attachments no portal has, what the portals' texts say of them. */
  const judgeAll = async (list: typeof found): Promise<{ files: StageFile[]; unread: string[] }> => {
    const files: (StageFile & { candidate?: Candidate })[] = [];
    for (const f of list) files.push({ rel: f.rel, bytes: f.st.size, mtimeMs: f.st.mtimeMs, ...(await judge(f.rel, f.file, f.st)) });
    const ids = new Set(files.flatMap((f) => f.candidate?.ids ?? []));
    const named = await texts.named({ root, portals: live.own, ids, list: () => live.texts(), open: (f) => open(f, isPacked(f)) });
    const days = unusedDays(live.own);
    for (const f of files) {
      if (!f.candidate) continue;
      const why = usedBy(f.candidate, { now, days, portals: live.own, named });
      if (why === undefined) Object.assign(f, { held: 'unused', why: undefined });
      else f.why = why;
      delete f.candidate;
    }
    return { files, unread: named.unread };
  };

  const { files, unread } = await judgeAll(found);
  const notes = unread.map((f) => `it could not be read to its end, so what it names is not known: ${f}`);
  if (files.some((f) => f.held === 'unused')) notes.push(...ownTimes(root, live.own));
  const h = createHash('sha256');
  for (const f of files) h.update(`${f.rel}\0${f.bytes}\0${f.mtimeMs}\0${f.held === 'only' ? f.why : f.held === 'unused' ? '\0unused' : ''}\n`);
  for (const n of notes) h.update(`\0${n}\n`);
  const lost = async () => {
    const again = new Set([...live.touched(), ...files.filter((f) => f.held === 'login' || f.held === 'deleted' || f.held === 'unused').map((f) => f.rel)]);
    if (!again.size) return [];
    const before = live.used;
    live = new Live(root, sizes);
    for (const [rel, u] of before) if (!again.has(rel)) live.used.set(rel, u);
    liveRecords.clear();
    const second = await judgeAll(found.filter((f) => again.has(f.rel)));
    const out = second.files.filter((f) => f.held === 'only').map((f) => f.rel);
    if (second.unread.some((f) => !unread.includes(f))) out.push(...second.files.filter((f) => f.held === 'unused').map((f) => f.rel));
    // This look took a while too: whatever changed during it is not shown to be there.
    return [...new Set([...out, ...live.touched()])];
  };
  return { stage, files, diskBytes, problems, notes, seen: h.digest('hex').slice(0, 16), lost };
}

export const onlyHere = (l: Leftovers) => l.files.filter((f) => f.held === 'only');
const unused = (l: Leftovers) => l.files.filter((f) => f.held === 'unused');

const archiveName = (seen: string) => `beast-move-${seen}`;

/** Removes the stage and nothing else, after it archived what is only there when `archive` says so; the reasons it does not are the error. */
export async function removeLeftovers(root: string, o: { seen: string; lose?: number; archive?: number; unused?: number; by?: string }): Promise<{ stage: string; files: number; freedBytes: number; archived?: string; removed: StageFile[] }> {
  const l = await compareLeftovers(root);
  if (!l) throw new Error('there is no migrate/stage: nothing to remove');
  if (l.problems.length) throw new Error(`nothing was removed: ${l.problems.join('; ')}`);
  if (l.seen !== o.seen) throw new Error(`nothing was removed: the folder, or what is only in it, is not what was seen (${o.seen}; now ${l.seen}): compare again`);
  const only = onlyHere(l).length;
  const [word, n] = o.archive === undefined ? ['--lose', o.lose ?? 0] : ['--archive', o.archive];
  if (o.archive !== undefined && o.lose !== undefined) throw new Error('nothing was removed: --lose or --archive, not both');
  const all = o.archive === only + unused(l).length && o.unused === undefined; // the unused ones too
  const going = all ? 0 : unused(l).length;
  if (only !== n && !all) throw new Error(`nothing was removed: ${only} files are only here, and ${word} says ${n}`);
  if (going !== (o.unused ?? 0)) throw new Error(`nothing was removed: ${going} unused pictures and attachments would go for good, and --unused says ${o.unused ?? 0}`);
  const free = () => {
    const s = fs.statfsSync(path.dirname(l.stage));
    return s.bavail * s.bsize;
  };
  const beside = () => fs.readdirSync(path.dirname(l.stage)).filter((n) => n !== 'stage').sort().join('\n');
  const [before, siblings] = [free(), beside()];
  let archived: string | undefined;
  const kept = all ? [...onlyHere(l), ...unused(l)] : onlyHere(l);
  if (o.archive) {
    try {
      archived = await archiveFiles({ data: path.join(path.resolve(root), 'data'), stage: l.stage, name: archiveName(l.seen), files: kept, by: o.by ?? '' });
    } catch (e) {
      throw new Error(`nothing was removed: the archive failed: ${(e as Error).message}`);
    }
  }
  // The archive took a while: the portals went on writing and deleting.
  const safe = new Set(archived ? kept.map((f) => f.rel) : []);
  const lost = (await l.lost()).filter((f) => !safe.has(f));
  if (lost.length) throw new Error(`nothing was removed: a portal changed or deleted its own copy of ${lost.length} files meanwhile (${redactSecrets(lost.slice(0, 3).join(', '))}): compare again`);
  fs.rmSync(l.stage, { recursive: true }); // removes a link itself, never what it points at
  if (lstat(l.stage)) throw new Error('the stage is still there');
  if (beside() !== siblings) throw new Error('the stage is removed, and what is beside it changed meanwhile: look at the migrate folder');
  return { stage: l.stage, files: l.files.length, freedBytes: free() - before, archived, removed: l.files };
}

// ---------------------------------------------------------------- the command

const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(1)} kB`);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const sum = (l: StageFile[]) => size(l.reduce((a, f) => a + f.bytes, 0));
const span = (l: StageFile[]) => {
  const t = l.map((f) => f.mtimeMs).sort((a, b) => a - b);
  return `${day(t[0])} to ${day(t[t.length - 1])}`;
};
const SHOWN = 60;
const WHY_CHARS = 600;
const NAMED = 5;

/** A few of what a removal took, the largest first. */
function largest(files: StageFile[]): string[] {
  const out = [...files].sort((a, b) => b.bytes - a.bytes).slice(0, NAMED).map((f) => `  ${f.rel} (${size(f.bytes)})`);
  if (files.length > NAMED) out.push(`  and ${files.length - NAMED} more`);
  return out.map(redactSecrets);
}

/** `packed`: what the files that are only here take in the archive. */
export function describe(l: Leftovers, all = false, packed?: number): string[] {
  const out = [`${l.stage}: ${l.files.length} files, ${sum(l.files)}, ${size(l.diskBytes)} on the disk${l.files.length ? `, ${span(l.files)}` : ''}`, '', 'By folder:'];
  const groups = new Map<string, StageFile[]>();
  for (const f of l.files) {
    const p = f.rel.split('/');
    const k = p[0] === 'beast' && p[1] === 'data' ? p.slice(0, p.length > 3 ? 3 : 2).join('/') : p.length > 1 ? p[0] : '(top)';
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  for (const [k, g] of [...groups].sort()) out.push(`  ${k}: ${g.length} files, ${sum(g)}, ${span(g)}`);
  out.push('', 'Against the portals now:');
  for (const k of Object.keys(HELD) as Held[]) {
    const g = l.files.filter((f) => f.held === k);
    if (g.length) out.push(`  ${g.length} files, ${sum(g)}: ${HELD[k]}`);
  }
  const only = onlyHere(l);
  if (only.length) out.push('', 'Only here:');
  for (const f of all ? only : only.slice(0, SHOWN)) out.push(`  ${f.rel} (${size(f.bytes)}, ${day(f.mtimeMs)}): ${all || (f.why ?? '').length <= WHY_CHARS ? f.why : `${f.why!.slice(0, WHY_CHARS)} ... (--all lists them)`}`);
  if (!all && only.length > SHOWN) out.push(`  and ${only.length - SHOWN} more (--all lists them)`);
  const going = unused(l);
  const late = going.filter((f) => f.rel.startsWith('beast/data/attachments/'));
  if (going.length) out.push('', `Would go for good: ${going.length} files, ${sum(going)}, ${span(going)}: ${going.length - late.length} pictures and ${late.length} attachments. --archive ${only.length + going.length} without --unused would keep them too.`);
  if (all) for (const f of going) out.push(`  ${f.rel} (${size(f.bytes)}, ${day(f.mtimeMs)})`);
  if (l.notes.length) out.push('', 'To know:', ...l.notes.map((n) => `  ${n}`));
  if (only.length) out.push('', `The removal with --archive ${only.length} would keep the files that are only here in ${path.join(path.resolve(l.stage, '../..'), 'data', 'archive', archiveName(l.seen))}.`);
  if (packed !== undefined) out.push(`Packed they take ${size(packed)}, so the removal would free about ${size(l.diskBytes - packed)}.`);
  if (l.problems.length) out.push('', 'It would not be removed now:', ...l.problems.map((p) => `  ${p}`));
  else if (l.files.length) {
    const flags = `${only.length ? ` --archive ${only.length}` : ''}${going.length ? ` --unused ${going.length}` : ''}`;
    out.push('', 'The removal, once a person said so:', `  fffctl migrate --remove-leftovers --by LOGIN --seen ${l.seen}${flags}`);
  }
  out.push('', `Seen: ${l.seen}, only here: ${only.length}${going.length ? `, unused: ${going.length}` : ''}. Nothing was changed.`);
  return out.map(redactSecrets);
}

const USAGE = 'Usage: node server/migrateLeftovers.ts <root> [--all] | <root> --remove --by LOGIN --seen ID [--lose N | --archive N] [--unused M]';

async function main(argv: string[]) {
  const [root, ...rest] = argv;
  const words = rest.join(' ');
  if (root && !root.startsWith('-') && (words === '' || words === '--all')) {
    const l = await compareLeftovers(root);
    console.log(l ? describe(l, words === '--all', await packedBytes(l.stage, onlyHere(l))).join('\n') : 'There is no migrate/stage: nothing is left over.');
    return;
  }
  const m = /^--remove --by ([A-Za-z0-9_-]{1,64}) --seen ([0-9a-f]{16})(?: --(lose|archive) (\d{1,6}))?(?: --unused (\d{1,6}))?$/.exec(words);
  if (!root || root.startsWith('-') || !m) {
    console.error(USAGE);
    process.exit(2);
  }
  const r = await removeLeftovers(root, { seen: m[2], by: m[1], ...(m[3] === 'archive' ? { archive: Number(m[4]) } : { lose: Number(m[4] ?? 0) }), unused: m[5] === undefined ? undefined : Number(m[5]) });
  if (r.archived) console.log(`Archived ${m[4]} files that were only there, or may be, in ${r.archived}, each compared with its original.`);
  if (Number(m[5] ?? 0)) console.log(`${m[5]} unused pictures and attachments went with it, and are kept nowhere.`);
  console.log(`Removed ${r.stage}: ${r.files} files, by ${m[1]}. The disk has ${size(r.freedBytes)} more free.`);
  for (const line of largest(r.removed)) console.log(line);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`migrate leftovers: ${redactSecrets((e as Error).message)}`);
    process.exit(1);
  }
}
