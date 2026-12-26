/**
 * Every file change this process makes in a folder a project's fenced runs can write is made inside their fence (w11555;
 * docs/multi-project.md 3.2).
 *
 * A project's light child daemon and its agent hosts stand outside the fence and work on folders the runs write: a run that puts
 * a link there while one of them checks and then writes has it write anywhere this computer's account can. Asking at each place
 * that writes would miss the next one, so the calls of `node:fs` themselves are wrapped: one that changes a path the runs reach
 * (safeGit.ts workersReach) is made, with the same arguments and the same answer, by a small node inside the fence. A file that
 * `fs.promises.open` opens for writing is held open there, and its handle's calls are passed on one by one; every other way to
 * open one for writing (openSync, createWriteStream) is refused with EPERM. Paths elsewhere, and every process without a
 * launcher, are untouched. A worker thread has an `fs` of its own: the check threads (checkLane.ts) are handed the fence with each
 * ask and wrap theirs too (fenceThread); any other thread, and any other program, is not covered here.
 *
 * One node serves the calls of a minute and more; a worker thread holds its pipes, so that a *Sync call can wait for the answer.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel, type MessagePort, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { laneFence } from './checkLane.ts';
import { type GitLaunch, gitLauncherNow, type GitRefusal, launchedProgram, setGitLauncher, workersReach } from './safeGit.ts';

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
const LINE_MAX = 1024 * 1024;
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
const run = (line) => {
  const { i, s, f, a } = JSON.parse(line);
  const args = a.map(own);
  try {
    if (f === '$open') fs.promises.open(...args).then((h) => (held.set(i, h), say(i, String(i))), (e) => say(i, undefined, e));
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
  key: string;
  worker: Worker;
  port: MessagePort;
  /** [the id of the last answer to a call that waits, 1 once the helper is gone]. */
  flag: Int32Array;
  waiting: Map<number, (a: Answer) => void>;
  idle?: NodeJS.Timeout;
  /** Files it holds open for this process. */
  held: number;
  /** No new call begins on it. */
  gone?: boolean;
  /** Its thread is over: nothing answers any more. */
  ended?: boolean;
}

let lane: Lane | undefined;
let nextId = 0;

const eperm = (what: string, p: string, why: string): Error => Object.assign(new Error(`EPERM: ${what} '${p}': ${why} (w11555)`), { code: 'EPERM', syscall: what, path: p });

function laneNow(): Lane {
  const p = launchedProgram(process.execPath, ['-e', HELPER])!;
  const key = JSON.stringify([p.cmd, p.args]);
  if (lane && Atomics.load(lane.flag, 1)) lane.gone = true; // its end is told to the loop, which a run of *Sync calls holds
  if (lane && !lane.gone && lane.key === key) return lane;
  if (lane && !lane.gone) retire(lane); // the fence's rules changed: what it still does it does under those it began with
  const { port1, port2 } = new MessageChannel();
  const flag = new Int32Array(new SharedArrayBuffer(8));
  // A string source and an empty execArgv: the thread takes nothing from how this process was started.
  const worker = new Worker(LANE, { eval: true, execArgv: [], workerData: { cmd: p.cmd, args: p.args, env: p.env, port: port2, flag, max: LINE_MAX }, transferList: [port2] });
  const l: Lane = { key, worker, port: port1, flag, waiting: new Map(), held: 0 };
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
  return (lane = l);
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
    if (lane === l) lane = undefined;
  }, IDLE_MS);
  l.idle.unref();
}

/** The path a call was given, absolute; undefined: a descriptor or a handle, opened already. */
function pathOf(v: unknown): string | undefined {
  const p = typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString() : v instanceof URL ? fileURLToPath(v) : v instanceof Uint8Array ? Buffer.from(v).toString() : undefined;
  return p === undefined || path.isAbsolute(p) ? p : path.join(process.cwd(), p);
}

/** The folder `p` is in as the disk has it now: a path from elsewhere can lead into a run's folder through a link of the person's own. */
function realPlace(p: string): string {
  for (let d = path.dirname(p); ; d = path.dirname(d)) {
    try {
      return path.join(fs.realpathSync.native(d), path.relative(d, p));
    } catch {
      if (path.dirname(d) === d) return p;
    }
  }
}

const reached = (p: string): boolean => workersReach(p) || workersReach(realPlace(p));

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

interface Passed {
  fn: string;
  at: string;
  args: unknown[];
  /** A copy whose source only this process may read. */
  from?: string;
}

/** The call to pass on, or undefined when it changes nothing a run reaches. Throws when it may not be made at all. */
function passed(fn: string, args: unknown[]): Passed | undefined {
  const spots = CHANGES[fn];
  const at = spots.map((i) => pathOf(args[i])).find((p) => p !== undefined && reached(p));
  if (at === undefined) return undefined;
  // Made already: most mkdirs are, and looking changes nothing.
  if (fn === 'mkdir' && (args[1] as { recursive?: boolean } | undefined)?.recursive && fs.lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) return { fn: '', at, args: [] };
  const given = args.map((v, i) => (spots.includes(i) || (i === 0 && ['copyFile', 'cp', 'link'].includes(fn)) ? (pathOf(v) ?? v) : v));
  if (fn === 'copyFile' && !reached(given[0] as string)) return { fn, at, args: given, from: given[0] as string };
  try {
    return { fn, at, args: given.map(carried) };
  } catch (e) {
    throw eperm(fn, at, (e as Error).message);
  }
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
  return a;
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
  const checked = <T>(what: string, work: () => T): T => {
    try {
      return work();
    } catch (e) {
      const { code, path: p } = e as { code?: string; path?: string };
      const key = `${what} ${p ? path.dirname(p) : ''}`;
      if (code === 'EPERM' && !told.has(key) && told.size < 200) {
        told.add(key);
        say(`worker fence: ${(e as Error).message}`);
      }
      throw e;
    }
  };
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
      p.then((v) => process.nextTick(done as Fn, null, v), (e) => process.nextTick(done as Fn, e));
    };

  for (const fn of Object.keys(CHANGES)) {
    const start = (args: unknown[]) => {
      const c = checked(fn, () => passed(fn, args));
      return c && pass(c);
    };
    wrap(sync, `${fn}Sync`, (plain) => (...args) => {
      const c = checked(fn, () => passed(fn, args));
      return c ? passSync(c) : plain(...args);
    });
    wrap(sync, fn, (plain) => callback(plain, start));
    wrap(later, fn, (plain) => async (...args) => {
      const p = start(args);
      return p ? await p : plain(...args);
    });
  }
  const refuse = (what: string, v: unknown) => {
    const p = pathOf(v);
    if (p !== undefined && reached(p)) checked(what, () => { throw eperm(what, p, "a project's daemon opens no file for writing where its runs can write"); });
  };
  for (const [on, name] of [[sync, 'openSync'], [sync, 'open'], [later, 'open']] as const) {
    wrap(on, name, (plain) => on === later
      ? async (...args) => {
          const p = writes(args[1]) ? pathOf(args[0]) : undefined;
          return p !== undefined && reached(p) ? openThere(p, args[1], args[2]) : plain(...args);
        }
      : name === 'open'
        ? callback(plain, (args) => {
            if (writes(args[1])) refuse('open', args[0]);
            return undefined;
          })
        : (...args) => {
            if (writes(args[1])) refuse('open', args[0]);
            return plain(...args);
          });
  }
  wrap(sync, 'createWriteStream', (plain) => (...args) => {
    if ((args[1] as { fd?: unknown } | undefined)?.fd == null) refuse('open', args[0]);
    return plain(...args);
  });
  for (const fn of REFUSED) for (const [on, name] of [[sync, `${fn}Sync`], [later, fn]] as const) wrap(on, name, (plain) => (...args) => (refuse(fn, args[0]), plain(...args)));
  syncBuiltinESMExports();
  laneFence(gitLauncherNow);
  return (undo = () => {
    laneFence(undefined);
    for (const [on, name, plain] of was) on[name] = plain;
    syncBuiltinESMExports();
    if (lane && !lane.gone) retire(lane);
    lane = undefined;
    undo = undefined;
  });
}

/** A check thread's side (checkLane.ts serveChecks): its own file calls and its git go through the fence its asker has now. */
export function fenceThread(fence: GitLaunch | GitRefusal): void {
  setGitLauncher(() => fence);
  guardFiles();
}
