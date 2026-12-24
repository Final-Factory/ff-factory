import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { countSpawn } from './spawnCount.ts';
import { startCarrier } from './spawnThread.ts';

/**
 * A long-lived program whose pipes the daemon keeps, started and ended on a thread of its own (w11127). spawnThread.ts does this
 * for programs that run once and answer. On BEAST (2026-12-24 17:29 UTC) the start of the read-log helper held the daemon's loop
 * for about 27 s after a restart, and the end of one that never got ready for about 14 s: both are calls into Windows that return
 * only when it is done. A thread that is lost ends the child for its reader ('error', then 'exit' and 'close'); nothing starts
 * the program on the event loop instead.
 */
export interface PipedChild {
  stdin: NodeJS.WritableStream | null;
  stdout: NodeJS.ReadableStream | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(ev: string, f: (...a: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(ev: string, f: (...a: any[]) => void): unknown;
  kill(): unknown;
}

const SOURCE = `
const { spawn } = require('node:child_process');
let c;
const say = (m) => parentPort.postMessage(m);
parentPort.on('message', (m) => {
  if (m.start) {
    try {
      c = spawn(m.start.exe, m.start.args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: m.start.env });
    } catch (e) {
      say({ error: e.message, code: e.code });
      say({ close: null });
      return parentPort.close();
    }
    c.stdin.on('error', () => {});
    c.stdout.on('data', (d) => say({ out: d }));
    c.on('error', (e) => say({ error: e.message, code: e.code }));
    c.on('exit', (code) => say({ exit: code }));
    c.on('close', (code) => { say({ close: code }); parentPort.close(); });
  } else if (!c) return;
  else if (m.write !== undefined) c.stdin.write(m.write);
  else if (m.end) c.stdin.end();
  else if (m.kill) c.kill();
});
`;

export function startPiped(exe: string, args: string[], env: NodeJS.ProcessEnv): PipedChild {
  const child = new EventEmitter();
  const stdout = new PassThrough();
  let over = false;
  let exited = false;
  const exit = (code: number | null) => {
    if (exited) return;
    exited = true;
    child.emit('exit', code);
  };
  const close = (code: number | null) => {
    if (over) return;
    over = true;
    // As a child process does: 'close' comes once what it said has been read.
    stdout.once('close', () => child.emit('close', code));
    stdout.end();
  };
  const carrier = startCarrier(
    'thread',
    SOURCE,
    (m: { out?: Uint8Array; error?: string; code?: string; exit?: number | null; close?: number | null }) => {
      if (m.out) stdout.write(m.out);
      else if (m.error !== undefined) child.emit('error', Object.assign(new Error(m.error), m.code ? { code: m.code } : {}));
      else if (m.exit !== undefined) exit(m.exit);
      else if (m.close !== undefined) close(m.close);
    },
    (why) => {
      if (over) return;
      child.emit('error', new Error(`the thread that holds the program was lost: ${why}`));
      exit(null);
      close(null);
    },
  );
  const stdin = new Writable({
    decodeStrings: false,
    write: (chunk, _enc, done) => (carrier.postMessage({ write: chunk }), done()),
    final: (done) => (carrier.postMessage({ end: true }), done()),
  });
  countSpawn(exe);
  carrier.postMessage({ start: { exe, args, env: { ...env } } });
  return Object.assign(child, { stdin, stdout, kill: () => carrier.postMessage({ kill: true }) });
}
