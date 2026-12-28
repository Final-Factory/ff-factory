/**
 * Every file change this process makes in a folder a project's fenced runs can write is made inside their fence (w11555;
 * docs/multi-project.md 3.2).
 *
 * A project's light child daemon and its agent hosts stand outside the fence and work on folders the runs write: a run that puts
 * a link there while one of them checks and then writes has it write anywhere this computer's account can. Asking at each place
 * that writes would miss the next one, so the calls of `node:fs` themselves are wrapped: one that changes a path the runs reach
 * (fenceWay.ts) is made, with the same arguments and the same answer, by a small node inside the fence. A file that
 * `fs.promises.open` opens for writing is held open there, and its handle's calls are passed on one by one; every other way to
 * open one for writing (openSync, createWriteStream) is refused with EPERM. Paths elsewhere, and every process without a
 * launcher, are untouched. A worker thread has an `fs` of its own: the check threads (checkLane.ts) are handed the fence with each
 * ask and wrap theirs too (fenceThread); any other thread, and any other program, is not covered here.
 *
 * Reads are not passed on by themselves: they are many, and most only decide something. Work whose reads end up somewhere (an
 * archive, a push) runs in readFenced(): there each read by path outside the folders it names is made inside the fence too, and
 * the ways to read that have no such form are refused (w11561).
 *
 * One node serves the calls of a minute and more; a worker thread holds its pipes, so that a *Sync call can wait for the answer.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { laneFence } from './checkLane.ts';
import { projectNow, type ProjectRun } from './projectRun.ts';
import { wayReached, wayReachedLater } from './fenceWay.ts';
import { type GitLaunch, gitLauncherNow, type GitRefusal, launchedProgram, setGitLauncher } from './safeGit.ts';

/** The calls that change something by path, and which of their arguments name what they change. */
const CHANGES: Record<string, number[]> = {
  writeFile: [0], appendFile: [0], truncate: [0], mkdir: [0], mkdtemp: [0], rm: [0], rmdir: [0], unlink: [0],
  chmod: [0], lchmod: [0], chown: [0], lchown: [0], utimes: [0], lutimes: [0],
  rename: [0, 1], link: [0, 1], symlink: [1], copyFile: [1], cp: [1],
};
/** Those with no form that can be passed on. */
const REFUSED = ['mkdtempDisposable'];

const IDLE_MS = 60_000;
const SYNC_MS = 120_000;
/** A call nothing waits on in place: long enough for a big tree, and still an end to one that hangs. */
const ASYNC_MS = 30 * 60_000;
const LINE_MAX = 8 * 1024 * 1024;
/** What one answer about a folder's names or a whole file may be, before JSON and base64 (w11561). */
const ANSWER_MAX = 5 * 1024 * 1024;
/** What one read of an open file brings at most (base64 in one answer line), and one write takes. */
const READ_MAX = 512 * 1024;
const WRITE_MAX = 4 * 1024 * 1024;

/** The node inside the fence: one JSON line per call in, one per answer out. */
const HELPER = `const fs = require('node:fs');
const own = (v) => v && typeof v === 'object' ? ('$b' in v ? Buffer.from(v.$b, 'base64') : '$d' in v ? new Date(v.$d) : v) : v === null ? undefined : v;
const say = (i, v, e) => process.stdout.write(JSON.stringify(e ? { i, e: { code: e.code, message: String(e.message), errno: e.errno, syscall: e.syscall, path: e.path, dest: e.dest } } : { i, v: typeof v === 'string' ? v : undefined }) + '\\n');
const held = new Map();
const AT = {
  read: async (h, n, at) => { const b = Buffer.alloc(n); const { bytesRead } = await h.read(b, 0, n, at ?? null); return b.toString('base64', 0, bytesRead); },
  write: async (h, b, at) => String((await h.write(b, 0, b.length, at ?? null)).bytesWritten),
  stat: async (h) => JSON.stringify(await h.stat()),
  close: (h, id) => (held.delete(id), h.close()),
};
const F = fs.constants, KINDS = ['isFile', 'isDirectory', 'isSymbolicLink', 'isFIFO', 'isSocket', 'isCharacterDevice', 'isBlockDevice'];
const much = (what) => Object.assign(new Error('EFBIG: ' + what + ' is too big to be read through the worker fence'), { code: 'EFBIG' });
const look = (fn) => async (p, sure) => { const st = sure ? await fs.promises[fn](p, { bigint: true }) : fs[fn + 'Sync'](p, { bigint: true, throwIfNoEntry: false }); return st ? Object.fromEntries(Object.entries(st).filter(([, v]) => typeof v === 'bigint').map(([k, v]) => [k, String(v)])) : null; };
const READ = {
  stat: look('stat'), lstat: look('lstat'),
  access: async (p, mode) => { await fs.promises.access(p, mode); return 0; },
  exists: async (p) => fs.existsSync(p),
  readlink: (p) => fs.promises.readlink(p),
  realpath: (p) => fs.promises.realpath(p),
  realpathJs: async (p) => fs.realpathSync(p),
  readdir: async (p, recursive) => (await fs.promises.readdir(p, { withFileTypes: true, recursive: !!recursive })).map((d) => [d.name, KINDS.findIndex((k) => d[k]()) + 1, require('node:path').relative(p, d.parentPath)]),
  // Never waits for a pipe's writer: what a run put at the name may be anything.
  readFile: async (p) => {
    const h = await fs.promises.open(p, F.O_RDONLY | (F.O_NONBLOCK || 0));
    try {
      const st = await h.stat();
      if (st.isDirectory()) throw Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' });
      if (!st.isFile()) throw Object.assign(new Error('EINVAL: ' + p + ' is no regular file'), { code: 'EINVAL' });
      const all = [];
      for (let n = 0; ; ) { const b = Buffer.alloc(65536), { bytesRead } = await h.read(b, 0, b.length, null); if (!bytesRead) break; if ((n += bytesRead) > ${ANSWER_MAX}) throw much(p); all.push(b.subarray(0, bytesRead)); }
      return Buffer.concat(all).toString('base64');
    } finally { await h.close(); }
  },
};
const run = (line) => {
  const { i, s, f, a } = JSON.parse(line);
  const args = a.map(own);
  try {
    if (f === '$read') READ[args[0]](args[1], args[2]).then((v) => { const said = JSON.stringify(v); if (JSON.stringify(said).length > ${ANSWER_MAX} * 1.4) throw much(args[1]); say(i, said); }).catch((e) => say(i, undefined, e));
    else if (f === '$open') fs.promises.open(...args).then((h) => (held.set(i, h), say(i, String(i))), (e) => say(i, undefined, e));
    else if (f === '$at') { const [id, what, ...of] = args, h = held.get(id); (what === 'close' ? AT.close(h, id) : AT[what] ? AT[what](h, ...of) : h[what](...of)).then((v) => say(i, v), (e) => say(i, undefined, e)); }
    else if (s) say(i, fs[f + 'Sync'](...args));
    else fs.promises[f](...args).then((v) => say(i, v), (e) => say(i, undefined, e));
  } catch (e) { say(i, undefined, e); }
};
let rest = [];
process.stdin.setEncoding('utf8').on('data', (d) => {
  for (let at; (at = d.indexOf('\\n')) >= 0; d = d.slice(at + 1)) { rest.push(d.slice(0, at)); const line = rest.join(''); rest = []; run(line); }
  if (d) rest.push(d);
});`;

/** The thread between: it starts the helper, hands it the calls and brings the answers back, to the loop or to the call that waits. */
const LANE = `const { parentPort, workerData } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const { cmd, args, env, port, flag, max } = workerData;
const sync = new Set(), open = new Set();
let gone;
const answer = (m) => {
  open.delete(m.i);
  if (!sync.delete(m.i)) return parentPort.postMessage(m);
  port.postMessage(m);
  Atomics.store(flag, 0, m.i);
  Atomics.notify(flag, 0);
};
const lost = (why) => { gone ??= why; Atomics.store(flag, 1, 1); for (const i of [...open]) answer({ i, e: { code: 'EIO', message: 'the node inside the worker fence ' + gone } }); };
// Said at once: on Windows the Low node below this one may keep the pipes open, so 'close' may never come. It ends as they shut.
const end = (why) => { c.kill('SIGKILL'); lost(why + ' and was ended'); process.exit(); };
const c = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let err = '', rest = '';
c.on('error', (e) => { lost('did not start: ' + e.message); process.exit(); });
c.on('close', (code) => { lost('ended (' + code + ')' + (err.trim() ? ': ' + err.trim().split('\\n').pop() : '')); process.exit(); });
c.stdin.on('error', () => undefined);
c.stderr.setEncoding('utf8').on('data', (d) => (err = (err + d).slice(-2000)));
c.stdout.setEncoding('utf8').on('data', (d) => {
  rest += d;
  for (let at; (at = rest.indexOf('\\n')) >= 0; ) {
    const line = rest.slice(0, at);
    rest = rest.slice(at + 1);
    let m;
    try { m = JSON.parse(line); } catch { return end('answered no JSON'); }
    if (m && open.has(m.i)) answer(m);
  }
  if (rest.length > max) end('answered too much');
});
const take = (m) => {
  if (m === 'end') return void c.stdin.end();
  if (m === 'kill') return end('did not answer');
  open.add(m.i);
  if (m.s) sync.add(m.i);
  if (gone) return lost(gone);
  c.stdin.write(m.line + '\\n');
};
parentPort.on('message', take);
port.on('message', take);`;

interface Answer {
  i: number;
  v?: unknown;
  e?: { code?: string; message?: string; errno?: number; syscall?: string; path?: string; dest?: string };
}

interface Lane {
  project: ProjectRun;
  key: string;
  worker: Worker;
  port: MessagePort;
  /** [the id of the last answer to a call that waits, 1 once the helper is gone]. */
  flag: Int32Array;
  waiting: Map<number, (a: Answer) => void>;
  /** Its helper runs: it answered a call. */
  up?: boolean;
  idle?: NodeJS.Timeout;
  /** Files it holds open for this process. */
  held: number;
  /** No new call begins on it. */
  gone?: boolean;
  /** Its thread is over: nothing answers any more. */
  ended?: boolean;
}

/** One for each project, whose fence it is in (projectRun.ts). */
const lanes = new Map<ProjectRun, Lane>();
let nextId = 0;

const eperm = (what: string, p: string, why: string): Error => Object.assign(new Error(`EPERM: ${what} '${p}': ${why} (w11555)`), { code: 'EPERM', syscall: what, path: p });

const helperNow = () => launchedProgram(process.execPath, ['-e', HELPER]);
const keyOf = (p: { cmd: string; args: readonly string[] }): string => JSON.stringify([p.cmd, p.args]);

function laneNow(): Lane {
  const p = helperNow()!;
  const key = keyOf(p);
  const project = projectNow();
  const lane = lanes.get(project);
  if (lane && Atomics.load(lane.flag, 1)) lane.gone = true; // its end is told to the loop, which a run of *Sync calls holds
  if (lane && !lane.gone && lane.key === key) return lane;
  if (lane && !lane.gone) retire(lane); // the fence's rules changed: what it still does it does under those it began with
  const { port1, port2 } = new MessageChannel();
  const flag = new Int32Array(new SharedArrayBuffer(8));
  // A string source and an empty execArgv: the thread takes nothing from how this process was started.
  const worker = new Worker(LANE, { eval: true, execArgv: [], workerData: { cmd: p.cmd, args: p.args, env: p.env, port: port2, flag, max: LINE_MAX }, transferList: [port2] });
  const l: Lane = { project, key, worker, port: port1, flag, waiting: new Map(), held: 0 };
  const lost = (why: string) => {
    l.gone = l.ended = true;
    clearTimeout(l.idle);
    port1.close();
    for (const [i, done] of [...l.waiting]) done({ i, e: { code: 'EIO', message: `the way into the worker fence ${why}` } });
  };
  worker.on('message', (a: Answer) => l.waiting.get(a.i)?.(a));
  worker.on('error', (e: Error) => lost(`failed: ${e.message}`));
  worker.on('exit', () => lost('ended'));
  worker.unref();
  port1.unref();
  lanes.set(project, l);
  return l;
}

function retire(l: Lane): void {
  l.gone = true;
  clearTimeout(l.idle);
  if (!l.waiting.size && !l.held) l.worker.postMessage('end');
}

function rest(l: Lane): void {
  if (l.waiting.size) return;
  l.worker.unref();
  if (l.held) return;
  if (l.gone) return void l.worker.postMessage('end');
  clearTimeout(l.idle);
  l.idle = setTimeout(() => {
    if (l.waiting.size) return;
    retire(l);
    if (lanes.get(l.project) === l) lanes.delete(l.project);
  }, IDLE_MS);
  l.idle.unref();
}

/** The path a call was given, absolute; undefined: a descriptor or a handle, opened already. */
function pathOf(v: unknown): string | undefined {
  const p = typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString() : v instanceof URL ? fileURLToPath(v) : v instanceof Uint8Array ? Buffer.from(v).toString() : undefined;
  if (p === undefined || path.isAbsolute(p)) return p;
  // Joined, `..` would go before a link in front of it is followed; Windows takes it away so itself.
  if (process.platform !== 'win32') return `${process.cwd()}/${p}`;
  // `D:name` is below the folder that drive is at, which path.resolve() knows; it drops a separator at the end.
  const at = path.resolve(p);
  return /[\\/]\.?$/.test(p) && !at.endsWith('\\') ? `${at}\\` : at;
}

/** Which of a call's paths the system follows through a link at their last name; the other calls change the link itself. */
const FOLLOWED: Record<string, number[]> = {
  writeFile: [0], appendFile: [0], truncate: [0], chmod: [0], chown: [0], utimes: [0],
  copyFile: [0, 1], cp: [0, 1], link: [0],
};
const follows = (fn: string, i: number): boolean => FOLLOWED[fn]?.includes(i) ?? false;

/** One argument as the helper can read it; throws for what JSON cannot carry. */
function carried(v: unknown): unknown {
  if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (ArrayBuffer.isView(v)) return { $b: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') };
  if (v instanceof Date) return { $d: v.getTime() };
  if (typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    // `signal` stops a call that has not begun; one passed on runs to its end.
    const o = Object.entries(v).filter(([k, x]) => k !== 'signal' && x !== undefined);
    if (o.every(([, x]) => x === null || ['string', 'number', 'boolean'].includes(typeof x))) return Object.fromEntries(o);
  }
  throw new Error('its arguments cannot be passed into the worker fence');
}

/** What the helper answered, checked: a run may have a hand in it, so a path must be the one asked for. */
function settle(fn: string, at: string, a: Answer): unknown {
  if (a.e) {
    const { message, ...rest } = a.e;
    throw Object.assign(new Error(message ?? `${fn} failed inside the worker fence`), rest);
  }
  if (fn === '$read') return a.v;
  if (typeof a.v !== 'string') {
    if (fn === 'mkdtemp') throw eperm(fn, at, 'the worker fence gave no folder');
    return undefined;
  }
  if (fn === 'mkdtemp' && a.v.startsWith(at) && !/[\\/]/.test(a.v.slice(at.length)) && a.v.length > at.length) return a.v;
  if (fn === 'mkdir') {
    const first = a.v.replace(/^\\\\\?\\(?!UNC\\)/i, ''); // Windows' long form of the path, as node there answers it
    return path.resolve(at) === path.resolve(first) || path.resolve(at).startsWith(path.resolve(first) + path.sep) ? first : undefined;
  }
  throw eperm(fn, at, 'the worker fence answered with another path');
}

/** The folders whose files the work under way reads itself; undefined outside readFenced(). */
const reading = new AsyncLocalStorage<readonly string[] | undefined>();

/**
 * w11561: `work` with every read by path made inside the fence, but for those in `own`: folders of the daemon's that no run can
 * write. What a run swaps for a link is then followed with the run's rights, never with this account's. It holds for all that
 * `work` awaits on this thread; the check threads (startChecks.ts) and other programs read as before. With no launcher: plain.
 */
export function readFenced<T>(own: readonly string[], work: () => T): T {
  const reach = gitLauncherNow() && own.find((d) => wayReached(path.join(d, 'x')));
  if (reach !== undefined) throw runsWriteIn(reach);
  return fencedReads(own, work);
}
const runsWriteIn = (d: string) => new Error(`runs can write in ${d}, so what is there is not read outside the fence (w11561)`);
function fencedReads<T>(own: readonly string[], work: () => T): T {
  if (!gitLauncherNow()) return work();
  if (!undo) throw new Error('the file calls of this process are not wrapped, so its reads cannot be fenced (w11561)');
  return reading.run(own.map((d) => path.resolve(d)), work);
}

/** readFenced() for work that answers later: the look at `own` too is off the event loop (w11743). */
export async function readFencedLater<T>(own: readonly string[], work: () => Promise<T>): Promise<T> {
  if (gitLauncherNow()) for (const d of own) if (await wayReachedLater(path.join(d, 'x'))) throw runsWriteIn(d);
  return fencedReads(own, work);
}

/** `work` reading as the daemon does everywhere else: for a look that only decides something and needs this account's rights. */
export const readPlain = <T>(work: () => T): T => reading.run(undefined, work);

/** `o` with each of its methods run in readPlain(). */
export const readsPlain = <T extends object>(o: T): T =>
  new Proxy(o, {
    get(t, k) {
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === 'function' ? (...args: unknown[]) => readPlain(() => (v as (...a: unknown[]) => unknown).apply(t, args)) : v;
    },
  });

/** The path of a read that is to be made inside the fence; undefined: a plain one. */
function fencedPath(v: unknown): string | undefined {
  const own = reading.getStore();
  if (!own) return undefined;
  const p = pathOf(v);
  if (p === undefined) return undefined;
  const at = path.resolve(p);
  return own.some((d) => at === d || at.startsWith(d + path.sep)) ? undefined : p;
}

const BIG_STATS = Object.getPrototypeOf(fs.lstatSync(path.parse(process.execPath).root, { bigint: true })) as object;
const NS = ['atime', 'mtime', 'ctime', 'birthtime'] as const;
function statsOf(at: string, v: unknown, bigint: boolean): fs.Stats | fs.BigIntStats {
  const all = Object.entries(v && typeof v === 'object' ? v : {});
  if (!all.length || !all.every(([, x]) => typeof x === 'string' && /^-?\d{1,24}$/.test(x))) throw eperm('stat', at, 'the worker fence answered no file times');
  const big = Object.fromEntries(all.map(([k, x]) => [k, BigInt(x as string)]));
  if (bigint) return Object.assign(Object.create(BIG_STATS) as fs.BigIntStats, big);
  const plain: Record<string, number> = {};
  for (const [k, x] of Object.entries(big)) if (!k.endsWith('Ns')) plain[k] = Number(x);
  // As node counts them: whole seconds and the rest apart.
  for (const k of NS) plain[`${k}Ms`] = Number(big[`${k}Ns`]! / 1_000_000_000n) * 1000 + Number(big[`${k}Ns`]! % 1_000_000_000n) / 1e6;
  return Object.assign(Object.create(fs.Stats.prototype) as fs.Stats, plain);
}

type DirentOf = new (name: string, type: number, parentPath: string) => fs.Dirent;
function namesOf(at: string, v: unknown, types: boolean): (string | fs.Dirent)[] {
  const odd = (s: string) => s.split(/[\\/]/).includes('..') || path.isAbsolute(s);
  const { UV_DIRENT_FILE: f, UV_DIRENT_DIR: d, UV_DIRENT_LINK: l, UV_DIRENT_FIFO: p, UV_DIRENT_SOCKET: s, UV_DIRENT_CHAR: c, UV_DIRENT_BLOCK: b, UV_DIRENT_UNKNOWN: u } = fs.constants as unknown as Record<string, number>;
  const kinds = [u, f, d, l, p, s, c, b] as number[];
  return (Array.isArray(v) ? v : [undefined]).map((x) => {
    const [name, kind, below] = (Array.isArray(x) ? x : []) as unknown[];
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || name.includes('/') || (path.sep === '\\' && name.includes('\\')) || typeof below !== 'string' || odd(below) || kinds[kind as number] === undefined) throw eperm('readdir', at, 'the worker fence answered with no name');
    return types ? new (fs.Dirent as unknown as DirentOf)(name, kinds[kind as number]!, below ? path.join(at, below) : at) : below ? path.join(below, name) : name;
  });
}

interface Read {
  c: Passed;
  got: (v: unknown) => unknown;
}

/** One read as the helper is asked it, and what its answer becomes; undefined: a plain one. */
function readOf(fn: string, args: unknown[]): Read | undefined {
  const at = fencedPath(args[0]);
  if (at === undefined) return undefined;
  const o = (isOptions(args[1]) ? args[1] : { encoding: args[1] }) as { bigint?: boolean; throwIfNoEntry?: boolean; withFileTypes?: boolean; recursive?: boolean; encoding?: string | null; flag?: string };
  const ask = (what: string, more?: unknown): Passed => ({ fn: '$read', at, args: [what, at, more ?? null] });
  const text = (v: unknown) => {
    if (typeof v !== 'string') throw eperm(fn, at, 'the worker fence answered with no path');
    return v;
  };
  if (o.encoding && ['readdir', 'readlink', 'realpath', 'realpathJs'].includes(fn) && !/^utf-?8$/i.test(o.encoding)) throw eperm(fn, at, 'names are read through the worker fence as UTF-8 only');
  if (fn === 'stat' || fn === 'lstat') return { c: ask(fn, o.throwIfNoEntry !== false), got: (v) => (v === null && o.throwIfNoEntry === false ? undefined : statsOf(at, v, !!o.bigint)) };
  if (fn === 'access') return { c: ask(fn, typeof args[1] === 'number' ? args[1] : 0), got: () => undefined };
  if (fn === 'exists') return { c: ask(fn), got: (v) => v === true };
  if (fn === 'readdir') return { c: ask(fn, !!o.recursive), got: (v) => namesOf(at, v, !!o.withFileTypes) };
  if (fn !== 'readFile') return { c: ask(fn), got: text };
  if (o.flag !== undefined && o.flag !== 'r') throw eperm(fn, at, 'a file is read through the worker fence with no flag');
  return {
    c: ask(fn),
    got: (v) => {
      const b = Buffer.from(text(v), 'base64');
      return o.encoding ? b.toString(o.encoding as BufferEncoding) : b;
    },
  };
}

const answered = (r: Read, a: unknown): unknown => {
  try {
    return r.got(JSON.parse(String(a)));
  } catch (e) {
    throw e instanceof SyntaxError ? eperm('read', r.c.at, 'the worker fence answered no JSON') : e;
  }
};

/** A file of a run's as a stream, read inside the fence. */
async function* bytesOf(at: string, o: { start?: number; end?: number; highWaterMark?: number }): AsyncGenerator<Buffer> {
  const h = await openThere(at, READ_FLAGS, undefined);
  try {
    for (let pos = o.start ?? 0; pos <= (o.end ?? Infinity); ) {
      const b = Buffer.allocUnsafe(Math.min(READ_MAX, (o.end ?? Infinity) - pos + 1));
      const { bytesRead } = await h.read(b, 0, b.length, pos);
      if (!bytesRead) return;
      pos += bytesRead;
      yield b.subarray(0, bytesRead);
    }
  } finally {
    await h.close().catch(() => undefined);
  }
}

interface Passed {
  fn: string;
  at: string;
  args: unknown[];
  /** A copy whose source only this process may read. */
  from?: string;
}

/** The call to pass on, or undefined when it changes nothing a run reaches. Throws when it may not be made at all. */
function passed(fn: string, args: unknown[], reach = wayReached, isDir = isDirNow): Passed | undefined {
  const spots = CHANGES[fn];
  // What a run may have put at the source would be read with this account's rights, into a place of the daemon's own.
  if ((fn === 'copyFile' || fn === 'cp') && fencedPath(args[0]) !== undefined && !reach(pathOf(args[1]) ?? '', true)) throw eperm(fn, String(args[0]), 'a copy out of the worker fence is not made here (w11561)');
  const at = spots.map((i) => ({ p: pathOf(args[i]), i })).find(({ p, i }) => p !== undefined && reach(p, follows(fn, i)))?.p;
  if (at === undefined) return undefined;
  // Made already: most mkdirs are, and looking changes nothing.
  if (fn === 'mkdir' && (args[1] as { recursive?: boolean } | undefined)?.recursive && isDir(at)) return { fn: '', at, args: [] };
  const given = args.map((v, i) => (spots.includes(i) || (i === 0 && ['copyFile', 'cp', 'link'].includes(fn)) ? (pathOf(v) ?? v) : v));
  if (fn === 'copyFile' && !reach(given[0] as string, true)) return { fn, at, args: given, from: given[0] as string };
  try {
    return { fn, at, args: given.map(carried) };
  } catch (e) {
    throw eperm(fn, at, (e as Error).message);
  }
}

const isDirNow = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

/**
 * passed() for a call that has its answer later (w11743): the same answer, what it asks the disk asked off the event loop. All its
 * paths are judged by the folders as they were when it was made: where the runs write can change between two of them.
 */
async function passedLater(fn: string, args: unknown[]): Promise<Passed | undefined> {
  const l = gitLauncherNow();
  const reach = new Map<string, boolean>();
  for (const i of [...CHANGES[fn]!, ...(fn === 'copyFile' || fn === 'cp' ? [0] : [])]) {
    const p = pathOf(args[i]);
    const key = `${follows(fn, i)} ${p}`;
    if (p !== undefined && !reach.has(key)) reach.set(key, await wayReachedLater(p, follows(fn, i), l));
  }
  const c = passed(fn, args, (p, follow) => reach.get(`${follow} ${p}`) ?? p !== '', () => false);
  if (c?.fn !== 'mkdir' || !(args[1] as { recursive?: boolean } | undefined)?.recursive) return c;
  const there = await fs.promises.lstat(c.at).then((s) => s.isDirectory(), () => false);
  return there ? { fn: '', at: c.at, args: [] } : c;
}

const COPY = `const fs = require('node:fs'); const [to, mode, excl] = process.argv.slice(1);
try {
  if (!excl) fs.rmSync(to, { force: true });
  const out = fs.openSync(to, 'wx', Number(mode)), b = Buffer.alloc(1 << 20);
  for (let n; (n = fs.readSync(0, b, 0, b.length, null)) > 0; ) for (let o = 0; o < n; ) o += fs.writeSync(out, b, o, n - o);
} catch (e) { process.stderr.write(JSON.stringify({ code: e.code, message: e.message })); process.exitCode = 1; }`;

const copier = (c: Passed, fd: number) => launchedProgram(process.execPath, ['-e', COPY, '--', c.at, String(fs.fstatSync(fd).mode & 0o777), Number(c.args[2] ?? 0) & fs.constants.COPYFILE_EXCL ? '1' : ''])!;

function copied(c: Passed, code: number | null, stderr: string): void {
  if (code === 0) return;
  let e: Answer['e'] = { code: 'EIO', message: stderr.trim().split('\n').pop() || `the copy ended with ${code}` };
  try {
    e = JSON.parse(stderr) as Answer['e'];
  } catch {
    // the fence's own words
  }
  settle('copyFile', c.at, { i: 0, e });
}

/** A file only this process may read, copied to a run's folder: opened here, written there. */
function copyInSync(c: Passed): void {
  const fd = fs.openSync(c.from!, 'r');
  try {
    const p = copier(c, fd);
    const r = spawnSync(p.cmd, p.args, { env: p.env, stdio: [fd, 'ignore', 'pipe'], encoding: 'utf8', windowsHide: true, timeout: SYNC_MS, killSignal: 'SIGKILL' });
    if (r.error) throw r.error;
    copied(c, r.status, r.stderr);
  } finally {
    fs.closeSync(fd);
  }
}

async function copyIn(c: Passed): Promise<void> {
  const fd = fs.openSync(c.from!, 'r');
  try {
    const p = copier(c, fd);
    const child = spawn(p.cmd, p.args, { env: p.env, stdio: [fd, 'ignore', 'pipe'], windowsHide: true, timeout: ASYNC_MS, killSignal: 'SIGKILL' });
    let err = '';
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (err = (err + d).slice(-4000)));
    // On Windows what it started may outlive it and keep this pipe open: its end is waited for a moment only.
    child.on('exit', () => setTimeout(() => child.stderr!.destroy(), 1000).unref());
    const code = await new Promise<number | null>((resolve, reject) => child.on('error', reject).on('close', resolve));
    copied(c, code, err);
  } finally {
    fs.closeSync(fd);
  }
}

function lineOf(c: Passed, s: boolean): { i: number; s: boolean; line: string } {
  nextId = nextId >= 0x7ffffff0 ? 1 : nextId + 1;
  return { i: nextId, s, line: JSON.stringify({ i: nextId, s, f: c.fn, a: c.args }) };
}

function passSync(c: Passed): unknown {
  if (!c.fn) return undefined;
  if (c.from !== undefined) return copyInSync(c);
  const l = laneNow();
  const m = lineOf(c, true);
  Atomics.store(l.flag, 0, 0);
  l.port.postMessage(m);
  // In slices: a helper that ended before it took the call answers nothing.
  for (let left = SYNC_MS, ended = false; Atomics.wait(l.flag, 0, 0, 250) === 'timed-out'; left -= 250) {
    if (!ended && left > 0) {
      ended = Atomics.load(l.flag, 1) === 1;
      continue;
    }
    l.gone = true;
    if (!ended) l.worker.postMessage('kill');
    throw Object.assign(new Error(`${c.fn} '${c.at}': ${ended ? 'the node inside the worker fence ended' : `no answer from the worker fence in ${SYNC_MS / 1000} s`} (w11555)`), { code: ended ? 'EIO' : 'ETIMEDOUT' });
  }
  const a = receiveMessageOnPort(l.port)?.message as Answer | undefined;
  if (a?.i === m.i && !Atomics.load(l.flag, 1)) l.up = true;
  rest(l);
  if (a?.i !== m.i) throw eperm(c.fn, c.at, 'the worker fence answered another call');
  return settle(c.fn, c.at, a);
}

async function pass(c: Passed): Promise<unknown> {
  if (!c.fn) return undefined;
  if (c.from !== undefined) return copyIn(c);
  const l = laneNow();
  const a = await ask(l, c);
  rest(l);
  return settle(c.fn, c.at, a);
}

async function ask(l: Lane, c: Passed): Promise<Answer> {
  const m = lineOf(c, false);
  if (l.ended) return { i: m.i, e: { code: 'EIO', message: 'the node inside the worker fence ended' } };
  const a = await new Promise<Answer>((resolve) => {
    // Nothing more is asked of a helper that hangs; what else waits on it is told it ended.
    const late = setTimeout(() => {
      l.gone = true;
      l.worker.postMessage('kill');
    }, ASYNC_MS);
    late.unref();
    l.waiting.set(m.i, (got) => (clearTimeout(late), resolve(got)));
    clearTimeout(l.idle);
    l.worker.ref();
    l.worker.postMessage(m);
  });
  l.waiting.delete(m.i);
  if (!l.ended) l.up = true;
  return a;
}

/** Whether the next *Sync call on `at` would first wait for the fence's helper to start. */
export function fenceCold(at: string): boolean {
  if (!undo || !wayReached(at, true)) return false;
  const l = lanes.get(projectNow());
  if (!l?.up || l.gone || Atomics.load(l.flag, 1)) return true;
  try {
    const p = helperNow();
    return !!p && keyOf(p) !== l.key; // the fence's rules changed: the next call starts another helper
  } catch {
    return false; // refused: the call says so without a wait
  }
}

/**
 * w11567: the fence's helper started, off the event loop, for the *Sync calls on `at` that follow. It ends after IDLE_MS without a call,
 * and on a busy LothDesktop the one that started it again held the daemon for 6 s. Never throws, and waits no longer than such a call
 * would: the call that follows then says what is wrong.
 */
export async function warmFence(at: string): Promise<void> {
  if (!fenceCold(at)) return;
  let late: NodeJS.Timeout | undefined;
  try {
    const l = laneNow();
    const asked = ask(l, { fn: '$read', at, args: ['exists', at] }).then(() => rest(l));
    await Promise.race([asked, new Promise<void>((r) => (late = setTimeout(r, SYNC_MS)))]);
  } catch {
    // said by the call that follows
  } finally {
    clearTimeout(late);
  }
}

const isOptions = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !ArrayBuffer.isView(v);

/** A file the helper holds open: what the daemon's code uses of a FileHandle. Anything else of one is refused, `fd` first. */
class FencedHandle {
  private lane: Lane;
  private id: number;
  private at: string;
  private shut: Promise<void> | undefined;
  constructor(l: Lane, id: number, at: string) {
    this.lane = l;
    this.id = id;
    this.at = at;
  }
  private async call(what: string, ...args: unknown[]): Promise<string> {
    if (this.shut && what !== 'close') throw Object.assign(new Error('EBADF: file closed'), { code: 'EBADF' });
    const a = await ask(this.lane, { fn: '$at', at: this.at, args: [this.id, what, ...args.map(carried)] });
    if (what === 'close') this.lane.held--;
    rest(this.lane);
    if (a.e) settle(what, this.at, a);
    return typeof a.v === 'string' ? a.v : '';
  }
  async read(into: NodeJS.ArrayBufferView | Record<string, unknown>, offset?: unknown, length?: unknown, position?: unknown): Promise<{ bytesRead: number; buffer: unknown }> {
    if (isOptions(into)) return this.read((into.buffer as Buffer | undefined) ?? Buffer.alloc(16_384), into.offset, into.length, into.position);
    if (isOptions(offset)) return this.read(into, offset.offset, offset.length, offset.position);
    const view = Buffer.from(into.buffer, into.byteOffset, into.byteLength);
    const from = (offset as number | undefined) ?? 0;
    const want = Math.min((length as number | undefined) ?? view.length - from, view.length - from, READ_MAX);
    const got = Buffer.from(await this.call('read', want, position ?? undefined), 'base64');
    if (got.length > want) throw eperm('read', this.at, 'the worker fence answered more than was asked');
    got.copy(view, from);
    return { bytesRead: got.length, buffer: into };
  }
  async write(data: string | NodeJS.ArrayBufferView, a?: unknown, b?: unknown, c?: unknown) {
    if (typeof data === 'string') return { bytesWritten: await this.put(Buffer.from(data, (b as BufferEncoding | undefined) ?? 'utf8'), a as number | null | undefined), buffer: data };
    const o = isOptions(a) ? a : { offset: a, length: b, position: c };
    const from = (o.offset as number | undefined) ?? 0;
    const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength).subarray(from, o.length == null ? undefined : from + (o.length as number));
    return { bytesWritten: await this.put(view, o.position as number | null | undefined), buffer: data };
  }
  private async put(b: Buffer, position?: number | null): Promise<number> {
    let done = 0;
    while (done < b.length) {
      const piece = b.subarray(done, done + WRITE_MAX);
      const n = Number(await this.call('write', piece, typeof position === 'number' ? position + done : undefined));
      if (!(n > 0 && n <= piece.length)) throw Object.assign(new Error(`write '${this.at}' inside the worker fence wrote ${n} of ${piece.length} bytes (w11555)`), { code: 'EIO' });
      done += n;
    }
    return done;
  }
  async writeFile(data: string | NodeJS.ArrayBufferView, o?: BufferEncoding | { encoding?: BufferEncoding | null } | null): Promise<void> {
    if (typeof data !== 'string' && !ArrayBuffer.isView(data)) throw eperm('writeFile', this.at, 'a stream cannot be passed into the worker fence');
    await this.put(typeof data === 'string' ? Buffer.from(data, (typeof o === 'string' ? o : o?.encoding) ?? 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }
  appendFile(data: string | NodeJS.ArrayBufferView, o?: BufferEncoding | { encoding?: BufferEncoding | null } | null): Promise<void> {
    return this.writeFile(data, o);
  }
  async readFile(o?: BufferEncoding | { encoding?: BufferEncoding | null } | null): Promise<string | Buffer> {
    const all: Buffer[] = [];
    for (;;) {
      const got = Buffer.from(await this.call('read', READ_MAX), 'base64');
      if (!got.length) break;
      all.push(got);
    }
    const encoding = typeof o === 'string' ? o : o?.encoding;
    return encoding ? Buffer.concat(all).toString(encoding) : Buffer.concat(all);
  }
  async stat(o?: { bigint?: boolean }): Promise<fs.Stats> {
    if (o?.bigint) throw eperm('stat', this.at, 'bigint cannot be passed into the worker fence');
    const { atime: _a, mtime: _m, ctime: _c, birthtime: _b, ...plain } = JSON.parse(await this.call('stat')) as Record<string, unknown>;
    return Object.assign(Object.create(fs.Stats.prototype) as fs.Stats, plain);
  }
  async truncate(n = 0): Promise<void> {
    await this.call('truncate', n);
  }
  async sync(): Promise<void> {
    await this.call('sync');
  }
  async datasync(): Promise<void> {
    await this.call('datasync');
  }
  close(): Promise<void> {
    return (this.shut ??= this.call('close').then(() => undefined));
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  get fd(): number {
    throw eperm('open', this.at, 'a file held inside the worker fence has no descriptor here');
  }
}

async function openThere(at: string, flags: unknown, mode: unknown): Promise<FencedHandle> {
  const l = laneNow();
  l.held++; // from now on, so that it is not ended between the answer and the first call
  const a = await ask(l, { fn: '$open', at, args: [at, flags, mode].map(carried) });
  const got = !a.e && /^\d+$/.test(String(a.v));
  if (!got) l.held--;
  rest(l);
  if (!got) {
    settle('open', at, a);
    throw eperm('open', at, 'the worker fence gave no file');
  }
  return new FencedHandle(l, Number(a.v), at);
}

const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
/** Never waits for a pipe's writer (Windows has no such flag). */
const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
const writes = (flags: unknown): boolean => (typeof flags === 'number' ? (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0 : typeof flags === 'string' && !/^(?:r|rs|sr)$/.test(flags));

type Fn = (...args: any[]) => any;
type Fns = Record<string, Fn>;
let undo: (() => void) | undefined;
/** Whether this process's fs calls are wrapped: one by path is then made in the fence by itself. */
export const filesGuarded = (): boolean => undo !== undefined;

/**
 * Wrap this process's `node:fs` so. `say` gets one line per kind of refused call and folder. With no launcher set
 * (setGitLauncher) the wrapped calls are the plain ones. Answers what takes the wrapping off again (the tests).
 */
export function guardFiles(say: (line: string) => void = () => undefined): () => void {
  if (undo) return undo;
  const sync = fs as unknown as Fns;
  const later = fs.promises as unknown as Fns;
  const was: [Fns, string, Fn][] = [];
  const wrap = (on: Fns, name: string, make: (plain: Fn) => Fn) => {
    const plain = on[name];
    if (typeof plain !== 'function') return; // lchmod is macOS's alone
    was.push([on, name, plain]);
    on[name] = Object.assign(make(plain), plain);
  };
  const told = new Set<string>();
  const refused = (what: string, e: unknown): unknown => {
    const { code, path: p } = e as { code?: string; path?: string };
    const key = `${what} ${p ? path.dirname(p) : ''}`;
    if (code === 'EPERM' && !told.has(key) && told.size < 200) {
      told.add(key);
      say(`worker fence: ${(e as Error).message}`);
    }
    return e;
  };
  const checked = <T>(what: string, work: () => T): T => {
    try {
      return work();
    } catch (e) {
      throw refused(what, e);
    }
  };
  const checkedLater = <T>(what: string, work: Promise<T>): Promise<T> => work.catch((e: unknown) => Promise.reject(refused(what, e)));
  /** What `make` answers for a call it leaves to the plain one after all. */
  const PLAIN = Symbol('plain');
  const callback = (plain: Fn, make: (args: unknown[]) => Promise<unknown> | undefined): Fn =>
    function (this: unknown, ...args: unknown[]) {
      const done = args.at(-1);
      if (typeof done !== 'function') return plain.apply(this, args);
      let p: Promise<unknown> | undefined;
      try {
        p = make(args.slice(0, -1));
      } catch (e) {
        p = Promise.reject(e as Error);
      }
      if (!p) return plain.apply(this, args);
      p.then((v) => (v === PLAIN ? plain.apply(this, args) : process.nextTick(done as Fn, null, v))).catch((e) => process.nextTick(done as Fn, e));
    };

  for (const fn of Object.keys(CHANGES)) {
    const start = async (args: unknown[]): Promise<unknown> => {
      const c = await checkedLater(fn, passedLater(fn, args));
      return c ? pass(c) : PLAIN;
    };
    wrap(sync, `${fn}Sync`, (plain) => (...args) => {
      const c = checked(fn, () => passed(fn, args));
      return c ? passSync(c) : plain(...args);
    });
    // With no launcher the plain call, at once.
    wrap(sync, fn, (plain) => callback(plain, (args) => (gitLauncherNow() ? start(args) : undefined)));
    wrap(later, fn, (plain) => async (...args) => {
      const v = gitLauncherNow() ? await start(args) : PLAIN;
      return v === PLAIN ? plain(...args) : v;
    });
  }
  // The reads of work in readFenced(), and only those.
  const readSync = (fn: string, args: unknown[]): { v: unknown } | undefined => {
    const r = readOf(fn, args);
    return r && { v: answered(r, passSync(r.c)) };
  };
  const readLater = (fn: string, args: unknown[]): Promise<unknown> | undefined => {
    const r = readOf(fn, args);
    return r && pass(r.c).then((a) => answered(r, a));
  };
  for (const fn of ['stat', 'lstat', 'access', 'readdir', 'readFile', 'readlink', 'realpath']) {
    // node's own realpath and the system's answer alike but for a drive made with `subst` and the like: each is asked as itself.
    const here = fn === 'realpath' ? 'realpathJs' : fn;
    wrap(sync, `${fn}Sync`, (plain) => (...args) => {
      const r = readSync(here, args);
      return r ? r.v : plain(...args);
    });
    wrap(sync, fn, (plain) => callback(plain, (args) => readLater(here, args)));
    wrap(later, fn, (plain) => async (...args) => {
      const p = readLater(fn, args);
      return p ? await p : plain(...args);
    });
  }
  const native = [sync.realpathSync, sync.realpath] as unknown as { native: Fn }[];
  native[0]!.native = ((plain: Fn): Fn => (...args) => {
    const r = readSync('realpath', args);
    return r ? r.v : plain(...args);
  })(native[0]!.native);
  native[1]!.native = callback(native[1]!.native, (args) => readLater('realpath', args));
  wrap(sync, 'existsSync', (plain) => (...args) => {
    const r = readSync('exists', args);
    return r ? r.v : plain(...args);
  });
  wrap(sync, 'createReadStream', (plain) => (...args) => {
    const o = (typeof args[1] === 'string' ? { encoding: args[1] } : (args[1] ?? {})) as { fd?: unknown; encoding?: BufferEncoding; start?: number; end?: number };
    const p = o.fd == null ? fencedPath(args[0]) : undefined;
    if (p === undefined) return plain(...args);
    const from = Readable.from(bytesOf(p, o), { objectMode: false });
    return o.encoding ? from.setEncoding(o.encoding) : from;
  });
  const noRead = (what: string, v: unknown) => {
    const p = fencedPath(v);
    if (p !== undefined) throw eperm(what, p, 'it has no form that reads inside the worker fence (w11561)');
  };
  for (const [on, name] of [[sync, 'opendirSync'], [sync, 'opendir'], [later, 'opendir'], [sync, 'openAsBlob']] as const) wrap(on, name, (plain) => (...args) => (noRead(name, args[0]), plain(...args)));
  const noWrite = (what: string, p: string) => checked(what, () => { throw eperm(what, p, "a project's daemon opens no file for writing where its runs can write"); });
  const refuse = (what: string, v: unknown, follow = true) => {
    const p = pathOf(v);
    if (p !== undefined && wayReached(p, follow)) noWrite(what, p);
  };
  const refuseLater = async (what: string, v: unknown, follow = true): Promise<typeof PLAIN> => {
    const p = pathOf(v);
    if (p !== undefined && (await wayReachedLater(p, follow))) noWrite(what, p);
    return PLAIN;
  };
  for (const [on, name] of [[sync, 'openSync'], [sync, 'open'], [later, 'open']] as const) {
    wrap(on, name, (plain) => on === later
      ? async (...args) => {
          const p = writes(args[1]) ? pathOf(args[0]) : undefined;
          if (p !== undefined && gitLauncherNow() && (await wayReachedLater(p, true))) return openThere(p, args[1], args[2]);
          const from = writes(args[1]) ? undefined : fencedPath(args[0]);
          return from !== undefined ? openThere(from, READ_FLAGS, undefined) : plain(...args);
        }
      : name === 'open'
        ? callback(plain, (args) => {
            if (writes(args[1])) return gitLauncherNow() ? refuseLater('open', args[0]) : undefined;
            noRead('open', args[0]);
            return undefined;
          })
        : (...args) => {
            if (writes(args[1])) refuse('open', args[0]);
            else noRead('openSync', args[0]);
            return plain(...args);
          });
  }
  wrap(sync, 'createWriteStream', (plain) => (...args) => {
    if ((args[1] as { fd?: unknown } | undefined)?.fd == null) refuse('open', args[0]);
    return plain(...args);
  });
  for (const fn of REFUSED) for (const [on, name] of [[sync, `${fn}Sync`], [later, fn]] as const) wrap(on, name, (plain) => (on === later ? async (...args) => (await refuseLater(fn, args[0], false), plain(...args)) : (...args) => (refuse(fn, args[0], false), plain(...args))));
  syncBuiltinESMExports();
  laneFence(gitLauncherNow);
  return (undo = () => {
    laneFence(undefined);
    for (const [on, name, plain] of was) on[name] = plain;
    syncBuiltinESMExports();
    for (const l of lanes.values()) if (!l.gone) retire(l);
    lanes.clear();
    undo = undefined;
  });
}

/** A check thread's side (checkLane.ts serveChecks): its own file calls and its git go through the fence its asker has now, or through none. */
export function fenceThread(fence: GitLaunch | GitRefusal | undefined): void {
  setGitLauncher(fence && (() => fence));
  if (fence) guardFiles();
}
