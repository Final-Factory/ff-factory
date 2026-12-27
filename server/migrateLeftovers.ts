// w11650: what BEAST's move into this VM (October 2026, scripts/fff-migrate.ts) left in <root>/migrate/stage: the raw copy of
// BEAST's data it pulled. A cut-over never removes it. This compares every file of it with what the portals hold now, and
// removes that one folder, only for the state of it a person has seen the comparison of.
//
//   node server/migrateLeftovers.ts <root> [--all]                          compares, writes nothing
//   node server/migrateLeftovers.ts <root> --remove --by LOGIN --seen ID [--lose N | --archive N]
//
// --archive keeps the N files that are only in the stage, in <root>/data/archive/beast-move-<ID>, before it removes the stage.
// It prints paths, sizes, dates, counts and record ids: never a file's text, and of a file that holds secrets only its path.
// The December split's undo data (data/backups, .h4-*) is not read as a portal's own copy: it goes one day too.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ATTACHMENT_DEFAULTS, type AttachmentRecord } from './attachments.ts';
import { guardRecord } from './h4Chats.ts';
import { lstat, plainSize } from './h4Files.ts';
import { copyFile, ownerOf } from './h4Reports.ts';
import { readTombstone } from './mediaRetention.ts';
import { redactSecrets } from './secrets.ts';
import { SECRET_FILES } from './vmMigration.ts';

/** Why a file of the stage needs no keeping; `only` is what nothing explains. */
export const HELD = {
  same: 'the same file (SHA-256) is in a portal now',
  text: 'every line is in a portal\'s file now',
  changed: 'every event is in a portal\'s file now, some reworded since (a secret taken out, a prompt answered)',
  older: 'an older version: every record in it is in a portal\'s file now',
  deleted: 'a portal deleted it by its own rules (old chats, pictures, attachments)',
  resume: 'Claude Code\'s own file of a conversation whose history a portal has, or deleted by its rules',
  tool: 'the move\'s own list, or a shortcut made from a file beside it',
  login: 'an old login file: the portal\'s current one is newer and has every entry it names, or it expired',
  only: 'ONLY HERE',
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
  /** Names this state of the folder and what is only in it: --remove takes it. */
  seen: string;
}

const slash = (p: string) => p.split(path.sep).join('/');
const posix = process.platform !== 'win32';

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

/** The main portal's and every cell's own folder. */
function portals(root: string): string[] {
  const cells = path.join(root, 'projects');
  const own = lstat(cells)?.isDirectory() ? fs.readdirSync(cells).map((n) => path.join(cells, n)) : [];
  return [root, ...own].filter((r) => lstat(path.join(r, 'data'))?.isDirectory());
}

/** Plain files under `dir`, links not followed. */
function* plainFiles(dir: string, skip: ReadonlySet<string>): Generator<{ file: string; size: number }> {
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // gone since
  }
  for (const e of list) {
    const file = path.join(dir, e.name);
    if (skip.has(file)) continue;
    if (e.isDirectory()) yield* plainFiles(file, skip);
    else if (e.isFile()) {
      const size = plainSize(file);
      if (size !== undefined) yield { file, size };
    }
  }
}

class Live {
  readonly datas: string[];
  private readonly bySize = new Map<number, string[]>();
  /** Claude Code's files by their name's start, the conversation's id. */
  readonly claude = new Map<string, string[]>();
  private readonly hashes = new Map<string, Promise<string | undefined>>();
  readonly guarded = new Set<string>();

  constructor(root: string, sizes: ReadonlySet<number>) {
    const own = portals(root);
    this.datas = own.map((r) => path.join(r, 'data'));
    for (const r of own) {
      const archives = path.join(r, 'data', 'archive');
      const skip = new Set([path.join(r, 'data', 'backups')]);
      // A copy that stopped half way is no copy.
      if (lstat(archives)?.isDirectory()) for (const n of fs.readdirSync(archives)) if (n.endsWith(PARTIAL)) skip.add(path.join(archives, n));
      for (const top of ['config', 'data', 'review', 'secrets', path.join('home', '.claude')]) {
        for (const { file, size } of plainFiles(path.join(r, top), skip)) {
          if (sizes.has(size)) this.bySize.set(size, [...(this.bySize.get(size) ?? []), file]);
          const conversation = top.endsWith('.claude') && /^([\w-]+)\.jsonl(\.|$)/.exec(path.basename(file))?.[1];
          if (conversation) this.claude.set(conversation, [...(this.claude.get(conversation) ?? []), file]);
        }
      }
    }
    for (const d of this.datas) {
      for (const g of guardRecord(d)) this.guarded.add(g.id);
      for (const id of prunedIn(readJson(path.join(d, 'spend.json')))) this.guarded.add(id);
    }
  }

  async has(size: number, sha: string): Promise<boolean> {
    for (const f of this.bySize.get(size) ?? []) {
      if (!this.hashes.has(f)) this.hashes.set(f, hashStart(f));
      if ((await this.hashes.get(f)) === sha) return true;
    }
    return false;
  }

  /** The files a portal keeps `rel` (under data/) in: itself, packed, and its older parts (a.log.1). */
  versions(rel: string): string[] {
    const base = path.posix.basename(rel).replace(/\.gz$/, '');
    return this.datas.flatMap((d) => {
      const dir = path.join(d, path.posix.dirname(rel));
      if (!lstat(dir)?.isDirectory()) return [];
      return fs
        .readdirSync(dir)
        .filter((n) => (n === base || n.startsWith(`${base}.`)) && !n.endsWith('.tail'))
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

/** The sessions whose chat history the data guard deleted, by the spend record. */
function prunedIn(spend: unknown): string[] {
  const sessions = (spend as { sessions?: unknown } | undefined)?.sessions;
  if (!sessions || typeof sessions !== 'object') return [];
  return Object.entries(sessions)
    .filter(([, s]) => (s as { transcript?: { state?: string } } | null)?.transcript?.state === 'pruned')
    .map(([key, s]) => String((s as { id?: unknown }).id ?? key));
}

// ---------------------------------------------------------------- one file against another

function open(file: string): NodeJS.ReadableStream & AsyncIterable<Buffer> {
  const raw = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  if (!file.endsWith('.gz')) return raw as never;
  const z = zlib.createGunzip({ chunkSize: 1 << 20 });
  raw.on('error', (e) => z.destroy(e));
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

/** A file's lines, unpacked; `whole` false: the last one, without its line end. */
async function* linesOf(file: string): AsyncGenerator<{ line: Buffer; whole: boolean }> {
  let held: Buffer[] = [];
  for await (const chunk of open(file)) {
    let from = 0;
    for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, from)) {
      const end = chunk.subarray(from, nl);
      yield { line: held.length ? Buffer.concat([...held, end]) : end, whole: true };
      held = [];
      from = nl + 1;
    }
    if (from < chunk.length) held.push(Buffer.from(chunk.subarray(from)));
  }
  if (held.length) yield { line: Buffer.concat(held), whole: false };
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

/** Whether the live files together have every line of `file`; `missing` counts the lines they do not. */
async function compareText(file: string, live: string[], size: number, sha: string): Promise<{ held: 'text' | 'changed' } | { missing: number; of: number }> {
  if (!file.endsWith('.gz')) {
    for (const f of live) if ((await hashStart(f, size)) === sha) return { held: 'text' };
  }
  const have = new Set<string>();
  for (const f of live) {
    try {
      for await (const { line } of linesOf(f)) have.add(lineHash(line));
    } catch {
      // gone or cut short: what it gave counts
    }
  }
  let of = 0;
  const lost: (string | undefined)[] = [];
  for await (const { line, whole } of linesOf(file)) {
    if (!line.length) continue;
    of++;
    if (have.has(lineHash(line))) continue;
    const key = eventKey(line);
    // The copy was made while BEAST wrote: a last line cut in the middle is no event.
    if (!whole && key === undefined) continue;
    lost.push(key);
  }
  if (!lost.length) return { held: 'text' };
  const want = new Set(lost.filter((k) => k !== undefined));
  if (want.size) {
    for (const f of live) {
      try {
        for await (const { line } of linesOf(f)) {
          const k = eventKey(line);
          if (k !== undefined) want.delete(k);
        }
      } catch {
        // as above
      }
    }
  }
  const missing = lost.filter((k) => k === undefined || want.has(k)).length;
  return missing ? { missing, of } : { held: 'changed' };
}

/** The records in a JSON file, by where they are and their id: `items/w12`, `sessions/<id>`, `loginDays/2026-10-01`. */
export function recordsIn(v: unknown): Set<string> {
  const out = new Set<string>();
  const list = (at: string, a: unknown[]) => {
    for (const x of a) {
      const id = x && typeof x === 'object' ? ((x as { id?: unknown }).id ?? (x as { at?: unknown }).at) : x;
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

/** The settings in a config by their place (`fff/url`), never their value. */
function settingsIn(v: unknown, at = ''): string[] {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [at];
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
/** A record's id as it may be printed. */
const shown = (r: string) => (/^[\w./:@ -]{1,120}$/.test(r) && redactSecrets(r) === r ? r : '(an id not shown)');

export async function compareLeftovers(rootArg: string, now = Date.now()): Promise<Leftovers | undefined> {
  const root = path.resolve(rootArg);
  const problems: string[] = [];
  const { stage, files: found, diskBytes, there } = walkStage(root, problems);
  if (!there) return undefined;
  problems.push(...pending(root));
  const live = new Live(root, new Set(found.map((f) => f.st.size)));
  if (!live.datas.some((d) => path.resolve(d) === path.join(root, 'data'))) problems.push('the main portal has no data folder: nothing to compare with');
  if (!lstat(path.join(root, 'projects', 'final-factory', 'data'))?.isDirectory()) problems.push('Final Factory\'s own portal has no data folder here: nothing to compare with');

  const beast = path.join(stage, 'beast', 'data');
  const liveRecords = new Map<string, Set<string>>();
  const recordsNow = (rel: string) => {
    let s = liveRecords.get(rel);
    if (!s) {
      s = new Set(live.datas.flatMap((d) => [...recordsIn(readJson(path.join(d, rel)))]));
      liveRecords.set(rel, s);
    }
    return s;
  };
  // Which chat each of Claude Code's conversations is, and when each attachment was last used, by the copy itself.
  const chatOf = new Map<string, string>();
  const state = readJson(path.join(beast, 'state.json')) as { sessions?: unknown } | undefined;
  for (const s of Object.values(state?.sessions ?? {}) as { id?: string; sdkSessionId?: string }[]) if (s?.id && s.sdkSessionId) chatOf.set(s.sdkSessionId, s.id);
  const lastUsed = new Map<string, number>();
  const index = readJson(path.join(beast, 'attachments', 'index.json')) as { records?: AttachmentRecord[] } | undefined;
  for (const r of index?.records ?? []) lastUsed.set(r.sha256, Math.max(lastUsed.get(r.sha256) ?? 0, Date.parse(r.lastUsedAt) || now));
  const expired = (sha: string) => (lastUsed.get(sha) ?? now) < now - ATTACHMENT_DEFAULTS.retentionDays * 86_400_000;
  const expiredIds = new Set((index?.records ?? []).filter((r) => expired(r.sha256)).map((r) => r.id));
  const hasChat = (id: string) => live.guarded.has(id) || live.versions(`transcripts/${id}.jsonl`).length > 0;
  const secret = new Set(SECRET_FILES.map((f) => `beast/${f.replace(/^config\//, '')}`));

  const judge = async (rel: string, file: string, st: fs.Stats): Promise<{ held: Held; why?: string }> => {
    if (/^(beast|claude)\.manifest\.json$/.test(rel) || rel.endsWith('.jsonl.gz.tail')) return { held: 'tool' };
    const sha = await hashStart(file);
    if (sha === undefined) return { held: 'only', why: 'it cannot be read' };
    if (await live.has(st.size, sha)) return { held: 'same' };
    // Its text is not looked into, so that nothing of it can be printed.
    const login = rel.replace(/(\.json)\..*$/, '$1');
    if (secret.has(login)) {
      const why = loginKept(file, st, path.posix.basename(login), root, live.datas, now);
      return why === undefined ? { held: 'login' } : { held: 'only', why: `it may hold secrets: ${why}` };
    }

    if (rel.startsWith('claude/')) {
      const id = rel.split('/')[2]?.replace(/\.jsonl$/, '') ?? '';
      let why = 'no portal knows its conversation';
      if (/^claude\/[^/]+\/[^/]+\.jsonl$/.test(rel) && live.claude.has(id)) {
        const c = await compareText(file, live.claude.get(id)!, st.size, sha);
        if ('held' in c) return c;
        why = `${c.missing} of ${c.of} lines`;
      }
      const chat = chatOf.get(id);
      return chat && hasChat(chat) ? { held: 'resume' } : { held: 'only', why };
    }
    if (!rel.startsWith('beast/data/')) return { held: 'only', why: 'no portal has it' };
    const data = rel.slice('beast/data/'.length);
    const [top, second, third] = data.split('/');

    if (live.datas.some((d) => readTombstone(path.join(d, path.posix.dirname(data)))[path.posix.basename(data)])) return { held: 'deleted' };
    if (top === 'uploads' && live.guarded.has(second)) return { held: 'deleted' };
    if (top === 'attachments' && second === 'blobs' && expired(path.posix.basename(data))) return { held: 'deleted' };

    if (TEXT.test(data)) {
      const now = live.versions(data.replace(/(\.\d+)?(\.gz)?$/, ''));
      const chat = top === 'transcripts' && !third ? second.replace(/\.jsonl(\.gz)?$/, '') : undefined;
      if (now.length) {
        const c = await compareText(file, now, st.size, sha);
        return 'held' in c ? c : { held: 'only', why: `${c.missing} of ${c.of} lines` };
      }
      return chat && live.guarded.has(chat) ? { held: 'deleted' } : { held: 'only', why: 'no portal has it' };
    }
    const json = JSON_FILE.exec(data)?.[1];
    if (json && live.datas.some((d) => plainSize(path.join(d, json)) !== undefined)) {
      const v = readJson(file);
      if (v === undefined) return { held: 'only', why: 'it is not whole JSON' };
      const have = recordsNow(json);
      const gone = [...recordsIn(v)].filter((r) => !have.has(r));
      const explained = (r: string) => {
        const id = r.slice(r.indexOf('/') + 1);
        return live.guarded.has(id) || (json === 'attachments/index.json' && expiredIds.has(id));
      };
      const lost = gone.filter((r) => !explained(r));
      if (!lost.length) return { held: 'older' };
      return { held: 'only', why: `${lost.length} records: ${lost.map(shown).join(', ')}` };
    }
    return { held: 'only', why: 'no portal has it' };
  };

  const files: StageFile[] = [];
  for (const f of found) files.push({ rel: f.rel, bytes: f.st.size, mtimeMs: f.st.mtimeMs, ...(await judge(f.rel, f.file, f.st)) });
  const h = createHash('sha256');
  for (const f of files) h.update(`${f.rel}\0${f.bytes}\0${f.mtimeMs}\0${f.held === 'only' ? f.why : ''}\n`);
  return { stage, files, diskBytes, problems, seen: h.digest('hex').slice(0, 16) };
}

export const onlyHere = (l: Leftovers) => l.files.filter((f) => f.held === 'only');

const PARTIAL = '.partial';
const archiveOf = (root: string, seen: string) => path.join(root, 'data', 'archive', `beast-move-${seen}`);

/**
 * Copies what is only in the stage to the portal's data folder, each file read back and compared, before the stage goes.
 * The folder appears under its name only when it is whole. Written as the data folder's owner, who alone may read it: root
 * writes nothing in a folder another account could put a link in.
 */
async function archiveOnly(root: string, l: Leftovers, by: string): Promise<string> {
  const to = archiveOf(root, l.seen);
  const part = `${to}${PARTIAL}`;
  const asOwner = ownerOf(path.join(root, 'data'));
  const plain = (d: string) => {
    if (!lstat(d)?.isDirectory()) throw new Error(`${d} is not a plain folder`);
  };
  const only: (StageFile & { sha256: string })[] = [];
  for (const f of onlyHere(l)) {
    const sha256 = await hashStart(path.join(l.stage, f.rel));
    if (sha256 === undefined) throw new Error(`${f.rel} cannot be read`);
    only.push({ ...f, sha256 });
  }
  asOwner(() => {
    const parent = path.dirname(to);
    if (!lstat(parent)) fs.mkdirSync(parent, { mode: 0o700 });
    plain(parent);
    if (lstat(to)) throw new Error(`${to} is there already`);
    if (lstat(part)) {
      plain(part);
      fs.rmSync(part, { recursive: true });
    }
    fs.mkdirSync(part, { mode: 0o700 });
  });
  const sync = (p: string) => {
    if (!posix) return; // Windows opens no folder
    const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  const dirs = new Set([part]);
  for (const f of only) {
    const dst = path.join(part, 'files', f.rel);
    asOwner(() => fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 }));
    for (let d = path.dirname(dst); d !== part; d = path.dirname(d)) dirs.add(d);
    copyFile(path.join(l.stage, f.rel), dst, asOwner);
    asOwner(() => {
      fs.chmodSync(dst, 0o600);
      const h = createHash('sha256').update(fs.readFileSync(dst)).digest('hex');
      if (h !== f.sha256) throw new Error(`the copy of ${f.rel} is not the same file`);
      sync(dst);
    });
  }
  asOwner(() => {
    const list = path.join(part, 'archive.json');
    const what = 'What only BEAST\'s copy of October 2026 (migrate/stage) had when it was removed (w11650, RUNBOOK.md "What the cut-over leaves")';
    fs.writeFileSync(list, `${JSON.stringify({ what, by, at: new Date().toISOString(), files: only.map((f) => ({ path: f.rel, bytes: f.bytes, modified: new Date(f.mtimeMs).toISOString(), sha256: f.sha256 })) }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    sync(list);
    for (const d of dirs) sync(d);
    fs.renameSync(part, to);
    sync(path.dirname(to));
    const n = (fs.readdirSync(path.join(to, 'files'), { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile()).length;
    if (n !== only.length) throw new Error(`${to} has ${n} files, not ${only.length}`);
  });
  return to;
}

/** Removes the stage and nothing else, after it archived what is only there when `archive` says so; the reasons it does not are the error. */
export async function removeLeftovers(root: string, o: { seen: string; lose?: number; archive?: number; by?: string }): Promise<{ stage: string; files: number; freedBytes: number; archived?: string }> {
  const l = await compareLeftovers(root);
  if (!l) throw new Error('there is no migrate/stage: nothing to remove');
  if (l.problems.length) throw new Error(`nothing was removed: ${l.problems.join('; ')}`);
  if (l.seen !== o.seen) throw new Error(`nothing was removed: the folder, or what is only in it, is not what was seen (${o.seen}; now ${l.seen}): compare again`);
  const only = onlyHere(l).length;
  const [word, n] = o.archive === undefined ? ['--lose', o.lose ?? 0] : ['--archive', o.archive];
  if (o.archive !== undefined && o.lose !== undefined) throw new Error('nothing was removed: --lose or --archive, not both');
  if (only !== n) throw new Error(`nothing was removed: ${only} files are only here, and ${word} says ${n}`);
  const free = () => {
    const s = fs.statfsSync(path.dirname(l.stage));
    return s.bavail * s.bsize;
  };
  const beside = () => fs.readdirSync(path.dirname(l.stage)).filter((n) => n !== 'stage').sort().join('\n');
  const [before, siblings] = [free(), beside()];
  let archived: string | undefined;
  if (o.archive) {
    try {
      archived = await archiveOnly(path.resolve(root), l, o.by ?? '');
    } catch (e) {
      throw new Error(`nothing was removed: the archive failed: ${(e as Error).message}`);
    }
  }
  fs.rmSync(l.stage, { recursive: true }); // removes a link itself, never what it points at
  if (lstat(l.stage)) throw new Error('the stage is still there');
  if (beside() !== siblings) throw new Error('the stage is removed, and what is beside it changed meanwhile: look at the migrate folder');
  return { stage: l.stage, files: l.files.length, freedBytes: free() - before, archived };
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

export function describe(l: Leftovers, all = false): string[] {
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
  if (only.length) out.push('', `The removal with --archive ${only.length} would keep these in ${path.join(path.resolve(l.stage, '../..'), 'data', 'archive', `beast-move-${l.seen}`)}.`);
  if (l.problems.length) out.push('', 'It would not be removed now:', ...l.problems.map((p) => `  ${p}`));
  out.push('', `Seen: ${l.seen}, only here: ${only.length}. Nothing was changed.`);
  return out.map(redactSecrets);
}

const USAGE = 'Usage: node server/migrateLeftovers.ts <root> [--all] | <root> --remove --by LOGIN --seen ID [--lose N | --archive N]';

async function main(argv: string[]) {
  const [root, ...rest] = argv;
  const words = rest.join(' ');
  if (root && !root.startsWith('-') && (words === '' || words === '--all')) {
    const l = await compareLeftovers(root);
    console.log(l ? describe(l, words === '--all').join('\n') : 'There is no migrate/stage: nothing is left over.');
    return;
  }
  const m = /^--remove --by ([A-Za-z0-9_-]{1,64}) --seen ([0-9a-f]{16})(?: --(lose|archive) (\d{1,6}))?$/.exec(words);
  if (!root || root.startsWith('-') || !m) {
    console.error(USAGE);
    process.exit(2);
  }
  const r = await removeLeftovers(root, { seen: m[2], by: m[1], ...(m[3] === 'archive' ? { archive: Number(m[4]) } : { lose: Number(m[4] ?? 0) }) });
  if (r.archived) console.log(`Archived ${m[4]} files that were only there in ${r.archived}, each compared with its original.`);
  console.log(`Removed ${r.stage}: ${r.files} files, by ${m[1]}. The disk has ${size(r.freedBytes)} more free.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error(`migrate leftovers: ${redactSecrets((e as Error).message)}`);
    process.exit(1);
  }
}
