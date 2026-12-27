// sync-ok-file: every file call here is in the thread's source, never on the daemon's loop
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { projectNow } from '../server/projectRun.ts';

/**
 * Which project's work the daemon is handling, kept on disk (w11567, step 3f). One daemon is to serve every project of a
 * computer, so one project's message that hangs or crashes it takes the others' link down too. A process that dies that way
 * runs nothing more, so the next one could not say whose message it was.
 *
 * The main loop writes each message's project and type into shared memory and does no file call. A thread copies them to
 * <app dir>/handling/<pid>.json at once: a loop that never comes back, a SIGKILL or a native crash leaves the file with that
 * message still open. A daemon that ends in order removes its file. The next daemon reads what dead ones left, says it in the
 * log, and removes it.
 *
 * It covers what a message does before its first `await`. What it does after that runs under no mark, so the line then gives
 * the last messages and says that none was open. The file holds project ids, message types and times, never what a message says.
 */

/** Messages kept: enough to see what led up to a death that came after an await. */
export const HANDLING_KEPT = 8;
const PROJECT_BYTES = 64;
const WHAT_BYTES = 96;
/** Ints: [0] changes (odd while the main thread writes), [1] ended, [2] the thread is done, [3] messages begun. */
const HEAD_BYTES = 16;
/** A slot: its number and its two lengths, one int more so the times stay on 8 bytes, begun and done, the two texts. */
const SLOT_BYTES = 32 + PROJECT_BYTES + WHAT_BYTES;

export interface Handled {
  project: string;
  what: string;
  at: string;
  /** How long it held the loop. Absent: it was still open. */
  ms?: number;
}

export interface LeftHandling {
  pid: number;
  started: string;
  /** Oldest first. */
  last: Handled[];
}

// Plain JavaScript, run as an eval worker (CommonJS), as machine/freezeWatch.ts does.
const WORKER_SOURCE = `
const fs = require('node:fs');
const path = require('node:path');
const { workerData, parentPort } = require('node:worker_threads');
const { sab, dir, kept, headBytes, slotBytes, projectBytes, started } = workerData;
const head = new Int32Array(sab, 0, 4);
const text = (from, len) => Buffer.from(Buffer.from(sab, from, len)).toString('utf8');
const file = path.join(dir, process.pid + '.json');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// What the main thread wrote, or undefined while it is writing.
function read() {
  const seq = Atomics.load(head, 0);
  if (seq & 1) return undefined;
  const last = [];
  const begun = Atomics.load(head, 3);
  for (let n = Math.max(1, begun - kept + 1); n <= begun; n++) {
    const at = headBytes + ((n - 1) % kept) * slotBytes;
    const ints = new Int32Array(sab, at, 4);
    const times = new Float64Array(sab, at + 16, 2);
    last.push({
      project: text(at + 32, ints[1]),
      what: text(at + 32 + projectBytes, ints[2]),
      at: new Date(times[0]).toISOString(),
      ...(times[1] ? { ms: Math.round(times[1] - times[0]) } : {}),
    });
  }
  return Atomics.load(head, 0) === seq ? { seq, last } : undefined;
}

let fd;
// Ended before this thread was up (w11726): it makes nothing, and the next daemon reads what dead ones left.
if (!Atomics.load(head, 1)) try {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(dir)) {
    const m = /^(\\d+)\\.json$/.exec(name);
    // This process's own number: a daemon before a restart of the computer had it.
    if (!m || (Number(m[1]) !== process.pid && alive(Number(m[1])))) continue;
    try {
      const left = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (Array.isArray(left.last)) parentPort.postMessage({ left });
    } catch (e) {
      parentPort.postMessage({ error: name + ' could not be read: ' + e.message });
    }
    try { fs.unlinkSync(path.join(dir, name)); } catch (e) { parentPort.postMessage({ error: name + ' could not be removed: ' + e.message }); }
  }
  fd = fs.openSync(file, 'w', 0o600);
} catch (e) {
  parentPort.postMessage({ error: 'nothing is kept: ' + e.message });
}

let wrote = -1;
let size = 0;
let failed = false;
while (fd !== undefined && !Atomics.load(head, 1)) {
  const now = read();
  if (!now) continue;
  if (now.seq === wrote) { Atomics.wait(head, 0, now.seq); continue; }
  wrote = now.seq;
  const line = JSON.stringify({ pid: process.pid, started, last: now.last });
  // In place and over the longest one so far, so the file is whole JSON after every write.
  size = Math.max(size, Buffer.byteLength(line));
  try {
    fs.writeSync(fd, line + ' '.repeat(size - Buffer.byteLength(line)), 0);
    failed = false;
  } catch (e) {
    if (!failed) parentPort.postMessage({ error: 'not written: ' + e.message });
    failed = true;
  }
}
if (fd !== undefined) {
  try { fs.closeSync(fd); } catch {}
  try { fs.unlinkSync(file); } catch {}
}
Atomics.store(head, 2, 1);
Atomics.notify(head, 2);
`;

/** The log line for what a dead daemon left. */
export function leftLine(l: LeftHandling): string {
  const say = (h: Handled) => `${h.what} of ${h.project}`;
  const open = l.last.filter((h) => h.ms === undefined);
  const before = l.last.filter((h) => h.ms !== undefined).slice(-3);
  const was = open.length ? `it was still handling ${open.map((h) => `${say(h)} (since ${h.at})`).join(' and ')}` : 'no message was open';
  const then = before.length ? `; handled before: ${before.map((h) => `${say(h)} at ${h.at}`).join(', ')}` : '';
  return `handling: the daemon started ${l.started} (pid ${l.pid}) did not end in order; ${was}${then} (w11567)`;
}

export class Handling {
  private readonly head: Int32Array;
  private readonly sab: SharedArrayBuffer;
  private readonly bytes: Buffer;
  private readonly worker: Worker;
  private readonly exited: Promise<void>;
  private readonly onExit = () => {
    this.stop();
    // The process ends now: the thread gets a moment to take the file away. A disk that hangs holds the exit no longer than this.
    Atomics.wait(this.head, 2, 0, 500);
  };

  constructor(o: { dir: string; log: (line: string) => void }) {
    this.sab = new SharedArrayBuffer(HEAD_BYTES + HANDLING_KEPT * SLOT_BYTES);
    this.head = new Int32Array(this.sab, 0, 4);
    this.bytes = Buffer.from(this.sab);
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: { sab: this.sab, dir: o.dir, kept: HANDLING_KEPT, headBytes: HEAD_BYTES, slotBytes: SLOT_BYTES, projectBytes: PROJECT_BYTES, started: new Date().toISOString() },
      resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4 },
    });
    this.worker.on('message', (m: { left?: LeftHandling; error?: string }) => {
      if (m.error) o.log(`handling: ${m.error}`);
      if (m.left) o.log(leftLine(m.left));
    });
    this.worker.on('error', (e: unknown) => o.log(`handling: its thread failed: ${(e as Error)?.message ?? e}`));
    this.exited = new Promise((done) => {
      this.worker.on('exit', () => {
        Atomics.store(this.head, 2, 1);
        process.off('exit', this.onExit);
        done();
      });
    });
    this.worker.unref();
    process.on('exit', this.onExit);
  }

  /** Runs `work`, with its project (inProject's) and `what` on disk until it returns: for an async one, until its first await. */
  run<T>(what: string, work: () => T): T {
    const n = this.begin(projectNow().name ?? 'a project not known', what);
    try {
      return work();
    } finally {
      this.done(n);
    }
  }

  /** The daemon ends in order: its file goes. */
  stop(): void {
    Atomics.store(this.head, 1, 1);
    this.change(() => {});
  }

  /** After stop(): resolves once the thread is gone, so nothing is written in the folder any more (w11726). */
  ended(): Promise<void> {
    this.worker.ref();
    return this.exited;
  }

  private begin(project: string, what: string): number {
    const n = this.head[3] + 1;
    this.change(() => {
      const at = this.slot(n);
      const ints = new Int32Array(this.sab, at, 4);
      ints[0] = n;
      ints[1] = this.bytes.write(project, at + 32, PROJECT_BYTES);
      ints[2] = this.bytes.write(what, at + 32 + PROJECT_BYTES, WHAT_BYTES);
      new Float64Array(this.sab, at + 16, 2).set([Date.now(), 0]);
      this.head[3] = n;
    });
    return n;
  }

  private done(n: number): void {
    const at = this.slot(n);
    if (new Int32Array(this.sab, at, 1)[0] !== n) return;
    this.change(() => (new Float64Array(this.sab, at + 16, 2)[1] = Date.now()));
  }

  private slot = (n: number) => HEAD_BYTES + ((n - 1) % HANDLING_KEPT) * SLOT_BYTES;

  private change(write: () => void): void {
    Atomics.add(this.head, 0, 1);
    try {
      write();
    } finally {
      Atomics.add(this.head, 0, 1);
      Atomics.notify(this.head, 0);
    }
  }
}

/** Where a daemon keeps it. */
export const handlingDir = (appDir: string) => path.join(appDir, 'handling');

/** FF_HANDLING=off: nothing is kept, as before. */
export function startHandling(appDir: string, log: (line: string) => void, env: NodeJS.ProcessEnv = process.env): Handling | undefined {
  if (env.FF_HANDLING === 'off') return undefined;
  try {
    return new Handling({ dir: handlingDir(appDir), log });
  } catch (e) {
    log(`handling: not started: ${(e as Error).message}`);
    return undefined;
  }
}
