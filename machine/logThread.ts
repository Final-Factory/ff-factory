// The daemon's log lines, written from a thread of their own (w11127). The daemon's stdout is a file, and Node writes a file
// stdout synchronously: on BEAST's full disk (2026-12-25 00:01Z) one line held the event loop 6.0 s, and the log took 15 s of
// that minute. The thread gets each line as it is logged, so a main loop frozen or ended by the freeze watch right after it
// loses nothing, as lines queued on the loop would. At exit the daemon waits for the thread, then writes what is left itself.
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';

const WORKER_SOURCE = `
const fs = require('node:fs');
const { parentPort, workerData: { sab, fd } } = require('node:worker_threads');
const done = new Int32Array(sab);
parentPort.on('message', (line) => {
  try { for (let at = 0; at < line.length;) at += fs.writeSync(fd, line, at); } catch {}
  Atomics.add(done, 0, 1);
  Atomics.notify(done, 0);
});
`;

/** How long an exit waits for the thread to write one more line before the daemon writes the rest itself. */
const EXIT_WAIT_MS = 2000;

/**
 * From here on what `out` (the daemon's stdout) is given goes to the thread. Only when it is a file: Node does not hold the loop
 * for a pipe. A thread that dies leaves `out` as it was, with the lines it had not written. True when the thread writes.
 */
export function logOffLoop(out: NodeJS.WriteStream & { fd: number } = process.stdout): boolean {
  if (!fs.fstatSync(out.fd).isFile()) return false;
  const sab = new SharedArrayBuffer(4);
  const done = new Int32Array(sab);
  const waiting: Uint8Array[] = [];
  let written = 0;
  let on = true;
  const direct = out.write;
  const drop = () => {
    const n = Atomics.load(done, 0);
    waiting.splice(0, (n - written) | 0);
    written = n;
  };
  const stop = () => {
    if (!on) return;
    on = false;
    out.write = direct;
    drop();
    for (const line of waiting.splice(0)) out.write(line);
  };
  const w = new Worker(WORKER_SOURCE, { eval: true, workerData: { sab, fd: out.fd }, resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4 } });
  w.on('error', stop);
  w.on('exit', stop);
  w.unref();
  out.write = ((chunk: string | Uint8Array, enc?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) => {
    const line = typeof chunk === 'string' ? Buffer.from(chunk, typeof enc === 'string' ? enc : 'utf8') : chunk;
    drop();
    waiting.push(line);
    w.postMessage(line);
    const after = typeof enc === 'function' ? enc : cb;
    if (after) process.nextTick(after);
    return true;
  }) as typeof out.write;
  process.on('exit', () => {
    for (drop(); on && waiting.length; drop()) if (Atomics.wait(done, 0, written, EXIT_WAIT_MS) === 'timed-out') break;
    stop();
  });
  return true;
}
