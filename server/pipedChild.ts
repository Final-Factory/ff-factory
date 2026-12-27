import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { countSpawn } from './spawnCount.ts';
import { spawnMode, startCarrier } from './spawnThread.ts';

/**
 * A long-lived program whose pipes the daemon keeps, started and ended on a thread of its own (w11127). spawnThread.ts does this
 * for programs that run once and answer. On BEAST (2026-12-24 17:29 UTC) the start of the read-log helper held the daemon's loop
 * for about 27 s after a restart, and the end of one that never got ready for about 14 s: both are calls into Windows that return
 * only when it is done. A thread that is lost ends the child for its reader ('error', then 'exit' and 'close'); nothing starts
 * the program on the event loop instead.
 */
export interface PipedChild {
  /** Known once the program runs ('spawn'), as its start is not waited for. */
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  stdin: Writable | null;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(ev: string, f: (...a: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  once(ev: string, f: (...a: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(ev: string, f: (...a: any[]) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
  /** The program no longer keeps this process alive. */
  unref(): void;
}

export interface ProgramOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** stdin, stdout, stderr. */
  stdio: ['pipe' | 'ignore', 'pipe' | 'ignore', 'pipe' | 'ignore'];
  windowsHide?: boolean;
  signal?: AbortSignal;
}

const SOURCE = `
const { spawn } = require('node:child_process');
let c;
const say = (m) => parentPort.postMessage(m);
parentPort.on('message', (m) => {
  if (m.start) {
    const { exe, args, ...opts } = m.start;
    try {
      c = spawn(exe, args, opts);
    } catch (e) {
      say({ error: e.message, code: e.code });
      say({ close: null, signal: null });
      return parentPort.close();
    }
    if (c.pid) say({ pid: c.pid });
    if (c.stdin) c.stdin.on('error', () => {});
    if (c.stdout) c.stdout.on('data', (d) => say({ out: d }));
    if (c.stderr) c.stderr.on('data', (d) => say({ err: d }));
    c.on('error', (e) => say({ error: e.message, code: e.code }));
    c.on('exit', (code, signal) => say({ exit: code, signal }));
    c.on('close', (code, signal) => { say({ close: code, signal }); parentPort.close(); });
  } else if (!c) return;
  else if (m.write !== undefined) c.stdin.write(m.write);
  else if (m.end) c.stdin.end();
  else if (m.kill) c.kill(m.kill);
});
`;

type Said = { pid?: number; out?: Uint8Array; err?: Uint8Array; error?: string; code?: string; exit?: number | null; close?: number | null; signal?: NodeJS.Signals | null };

class ThreadChild extends EventEmitter implements PipedChild {
  pid?: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: Writable | null;
  stdout: PassThrough | null;
  stderr: PassThrough | null;
  private over = false;
  private exited = false;
  private readonly carrier: ReturnType<typeof startCarrier>;

  constructor(exe: string, args: string[], { signal, ...o }: ProgramOptions) {
    super();
    this.stdout = o.stdio[1] === 'pipe' ? new PassThrough() : null;
    this.stderr = o.stdio[2] === 'pipe' ? new PassThrough() : null;
    this.carrier = startCarrier('thread', SOURCE, (m: Said) => this.heard(m), (why) => {
      if (this.over) return;
      this.emit('error', new Error(`the thread that holds the program was lost: ${why}`));
      this.exit(null, null);
      this.close(null, null);
    });
    const { carrier } = this;
    this.stdin =
      o.stdio[0] === 'pipe'
        ? new Writable({
            decodeStrings: false,
            write: (chunk, _enc, done) => (carrier.postMessage({ write: chunk }), done()),
            final: (done) => (carrier.postMessage({ end: true }), done()),
          })
        : null;
    countSpawn(exe);
    carrier.postMessage({ start: { exe, args, windowsHide: true, ...o, env: { ...(o.env ?? process.env) } } });
    if (!signal) return;
    const abort = () => {
      if (this.exited) return;
      this.kill();
      this.emit('error', Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
    };
    if (signal.aborted) process.nextTick(abort);
    else {
      signal.addEventListener('abort', abort, { once: true });
      this.once('exit', () => signal.removeEventListener('abort', abort));
    }
  }

  private heard(m: Said) {
    if (m.pid !== undefined) {
      this.pid = m.pid;
      this.emit('spawn');
    } else if (m.out) this.stdout?.write(m.out);
    else if (m.err) this.stderr?.write(m.err);
    else if (m.error !== undefined) this.emit('error', Object.assign(new Error(m.error), m.code ? { code: m.code } : {}));
    else if (m.exit !== undefined) this.exit(m.exit, m.signal ?? null);
    else if (m.close !== undefined) this.close(m.close, m.signal ?? null);
  }

  private exit(code: number | null, signal: NodeJS.Signals | null) {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }

  /** As a child process does: 'close' comes once what it said has been read (what nobody reads is dropped). */
  private close(code: number | null, signal: NodeJS.Signals | null) {
    if (this.over) return;
    this.over = true;
    const open = [this.stdout, this.stderr].filter((s) => s !== null);
    let left = open.length;
    if (!left) this.emit('close', code, signal);
    for (const s of open) {
      s.once('close', () => --left || this.emit('close', code, signal));
      s.end();
      if (s.readableFlowing === null) s.resume();
    }
  }

  kill(signal: NodeJS.Signals = 'SIGTERM') {
    this.carrier.postMessage({ kill: signal });
  }

  unref() {
    this.carrier.unref();
  }
}

/** The program on a thread, its error output dropped. */
export function startPiped(exe: string, args: string[], env: NodeJS.ProcessEnv): PipedChild {
  return new ThreadChild(exe, args, { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
}

/**
 * A program that runs on while its starter goes on: on a thread where programs start on one (the daemon), else spawn's own child
 * (a command-line tool, which may end at once; a test; the portal's helper process mode).
 */
export function startProgram(exe: string, args: string[], o: ProgramOptions): PipedChild {
  const opts: ProgramOptions = { windowsHide: true, ...o };
  if (spawnMode() === 'thread') return new ThreadChild(exe, args, opts);
  return spawn(exe, args, opts) as PipedChild;
}
