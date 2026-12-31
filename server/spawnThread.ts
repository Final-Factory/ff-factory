/**
 * Programs started from a worker thread (w6077). Node's execFile awaits the program's output, but starting it (uv_spawn, on
 * Windows CreateProcess) runs on the calling thread before it returns. On BEAST that start alone held the daemon's loop: on
 * 2026-11-26 12:25-13:59 UTC its LoopWatch charged the synchronous part of `timer strayLowServers` (one PowerShell start) up to
 * 35.5 s and of `timer refreshMcpScopes` (one process listing) up to 8.9 s, in 62 of 117 "event loop: blocked" lines. Here the
 * start runs on a thread of its own, so the loop goes on answering while Windows starts the program.
 *
 * Behaviour is execFile's: the same options, error, stdout and stderr reach the callback. When the thread cannot start or keeps
 * dying, programs start on the calling thread again, as before (logged once), so nothing here can keep a program from running.
 *
 * w10867: on Linux a thread is not enough for a big process. uv_spawn is fork() there, which copies the page tables of the
 * whole process and holds its memory-map lock meanwhile, so the main thread waits at its next page fault whichever thread
 * forks. Measured (Linux 7.0, node 24, a 3.7 GB process, main-thread time lost per start): about 134 ms from the main
 * thread, 112 ms from a worker thread, 0 from a small helper process. So the portal runs the same code in a helper process
 * (mode 'process'): starting it is one fork, and every later one is of the small helper.
 */
import { AsyncResource } from 'node:async_hooks';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import { probeBegin } from './probeGuard.ts';
import { countSpawn } from './spawnCount.ts';

/**
 * w5616: execFile hands spawn only some of its options (cwd, env, shell, signal, uid, gid, windowsHide) and drops `detached`,
 * so a program it starts never leads a process group of its own and a group kill (`process.kill(-pid)`) misses what it
 * started. A `detached` start goes through spawn here instead, its output collected and answered as execFile answers it
 * (the exit code or signal on the error, stdout and stderr as text). Review w7786 5: execFile's `timeout` (SIGTERM to the
 * program, killed: true), `maxBuffer` (default 1 MiB, counted in characters here; the program is ended and the error is
 * ERR_CHILD_PROCESS_STDIO_MAXBUFFER) and an abort `signal` (spawn's own, on the calling thread; the thread aborts by message)
 * apply as they do there. Plain JavaScript, so the thread below runs the same code.
 */
const GROUP_EXEC_JS = `function groupExec(spawn, cmd, args, opts, done) {
  const c = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, windowsHide: true, stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'], signal: opts.signal });
  if (opts.input !== undefined && c.stdin) {
    c.stdin.on('error', () => {});
    c.stdin.end(opts.input);
  }
  const max = opts.maxBuffer === undefined ? 1024 * 1024 : opts.maxBuffer;
  let out = '';
  let err = '';
  let over = false;
  let killed = false;
  let failure = null;
  const stop = () => {
    killed = true;
    try {
      c.kill('SIGTERM');
    } catch (e) {
      // gone already
    }
  };
  const timer = opts.timeout > 0 ? setTimeout(stop, opts.timeout) : null;
  const end = (e) => {
    if (over) return;
    over = true;
    if (timer) clearTimeout(timer);
    done(e, out, err);
  };
  const take = (name) => (d) => {
    if (failure) return;
    if (name === 'stdout') out += d;
    else err += d;
    if ((name === 'stdout' ? out : err).length > max) {
      failure = Object.assign(new RangeError(name + ' maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      stop();
    }
  };
  c.stdout.setEncoding('utf8').on('data', take('stdout'));
  c.stderr.setEncoding('utf8').on('data', take('stderr'));
  c.on('error', (e) => end(e));
  c.on('close', (code, signal) => {
    if (failure) return end(failure);
    if (code === 0 && signal === null) return end(null);
    end(Object.assign(new Error('Command failed: ' + [cmd].concat(args).join(' ') + '\\n' + err), { code, signal, killed: killed || c.killed }));
  });
  return c;
}`;
const groupExec = new Function(`${GROUP_EXEC_JS}; return groupExec;`)() as (
  spawnFn: typeof spawn,
  cmd: string,
  args: string[],
  opts: { cwd?: string | URL; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; signal?: AbortSignal; input?: string },
  done: (err: unknown, stdout: string, stderr: string) => void,
) => ReturnType<typeof spawn>;

/** Where programs start: a worker thread, a helper process (w10867), or (false) the calling thread. */
export type SpawnMode = 'thread' | 'process' | false;

/** What runs a source off the calling thread, a worker thread or a helper process. */
export interface Carrier {
  postMessage(m: unknown): void;
  ref(): void;
  unref(): void;
  /** Ends it as a crash would; answers once it is gone. */
  terminate(): Promise<unknown>;
}

/** The helper's own environment: what node needs to run, never a token (each program's environment comes with its message). */
const HELPER_ENV = /^(path|home|lang|lc_all|tmpdir|temp|tmp|systemroot|windir)$/i;

/** The helper's end of the channel. It ends with its parent, and a terminal's Ctrl-C is the parent's to answer. */
const HELPER_PORT = `const parentPort = {
  on: (_event, f) => process.on('message', f),
  postMessage: (m) => { if (process.connected) process.send(m, () => {}); },
};
process.on('disconnect', () => {
  if (typeof cleanupOnDisconnect === 'function') cleanupOnDisconnect();
  process.exit(0);
});
process.on('SIGINT', () => {});
`;

/**
 * Runs `source` (plain CommonJS that uses `parentPort`) on a worker thread or in a helper process. `onLost` is called once,
 * when it ends by itself or by terminate(). The helper's output is dropped, so a crash of it can print nothing it was sent.
 */
export function startCarrier(mode: 'thread' | 'process', source: string, onMessage: (m: any) => void, onLost: (why: string) => void): Carrier {
  let over = false;
  const lost = (why: string) => {
    if (over) return;
    over = true;
    onLost(why);
  };
  if (mode === 'thread') {
    const w = new Worker(`const { parentPort } = require('node:worker_threads');\n${source}`, { eval: true });
    w.on('message', onMessage);
    w.on('error', (e: Error) => lost(e.message));
    w.on('exit', (code) => lost(`exit ${code}`));
    return w;
  }
  // The portal runs with --disable-sigusr1: a signal must not open an inspector on the helper either, whose memory sees tokens.
  const flags = process.allowedNodeEnvironmentFlags.has('--disable-sigusr1') ? ['--disable-sigusr1'] : [];
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => HELPER_ENV.test(k)));
  // Node copies NODE_V8_COVERAGE into any child whose env lacks the key (w906); a SIGKILL on terminate() would truncate its coverage JSON.
  if (process.env.NODE_V8_COVERAGE) env.NODE_V8_COVERAGE = '';
  const c = spawn(process.execPath, [...flags, '-e', HELPER_PORT + source], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', windowsHide: true });
  const gone = new Promise<void>((resolve) => {
    c.once('exit', () => resolve());
    c.once('error', () => resolve());
  });
  c.on('message', onMessage);
  c.on('error', (e) => lost(e.message));
  c.on('exit', (code, signal) => lost(signal ? `helper ended by ${signal}` : `helper exit ${code}`));
  // A channel that closed under a live helper answers nothing more: end it.
  c.on('disconnect', () => {
    c.kill('SIGKILL');
    lost('helper channel closed');
  });
  return {
    // A send that fails means the channel is closing: 'disconnect' or 'exit' then answers what is pending.
    postMessage: (m) => void c.send(m as object, () => {}),
    ref: () => {
      c.ref();
      c.channel?.ref();
    },
    unref: () => {
      c.unref();
      c.channel?.unref();
    },
    terminate: () => {
      c.kill('SIGKILL');
      return gone;
    },
  };
}

/**
 * Where the portal starts its programs (w10867): FF_SPAWN_THREAD=off, thread or process in its environment, else a helper
 * process on Linux and a thread elsewhere (Windows and macOS start a program without copying this process). A project cell
 * takes the thread: it is small, and its memory is capped.
 */
export function portalSpawnMode(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, cell: boolean): SpawnMode {
  const asked = env.FF_SPAWN_THREAD;
  if (asked === 'off') return false;
  if (asked === 'thread' || asked === 'process') return asked;
  return platform === 'linux' && !cell ? 'process' : 'thread';
}

/** The thread's (or helper's) code, plain JavaScript so it runs from the source tree and from the installed app alike. */
const THREAD = `
const { execFile, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const kids = new Map();
const streamKids = new Map();
const STREAM_WINDOW = 256 * 1024;
function killPidTreeOnExit(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    // sync-ok: helper process disconnect handler right before process.exit(0)
    try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
  }
  try { process.kill(pid, 'SIGKILL'); } catch {}
}
function killTreeAsync(c, signal) {
  if (process.platform === 'win32' && c.pid) {
    try {
      const k = spawn('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      k.on('error', () => { try { c.kill(signal); } catch {} });
      k.unref();
      return;
    } catch {}
  }
  try { c.kill(signal); } catch {}
}
function cleanupOnDisconnect() {
  for (const c of kids.values()) killPidTreeOnExit(c.pid);
  for (const entry of streamKids.values()) killPidTreeOnExit(entry.c.pid);
}
function packErr(e) {
  return { message: e.message, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path };
}
${GROUP_EXEC_JS}
function startStream(m) {
  const id = m.sSpawn;
  const stdio = ['pipe', 'pipe', 'pipe'];
  if (m.credFd) {
    while (stdio.length < m.credFd.fd) stdio.push('ignore');
    stdio[m.credFd.fd] = 'pipe';
  }
  let c;
  try {
    c = spawn(m.cmd, m.args, { cwd: m.cwd, env: m.env, windowsHide: m.windowsHide !== false, stdio });
  } catch (e) {
    parentPort.postMessage({ sErr: id, err: packErr(e) });
    return;
  }
  if (m.credFd) {
    const p = c.stdio[m.credFd.fd];
    if (p) {
      p.on('error', () => {});
      p.end(m.credFd.secret);
    }
  }
  const state = {
    c,
    outWin: STREAM_WINDOW,
    outPaused: false,
    errWin: STREAM_WINDOW,
    errPaused: false,
  };
  streamKids.set(id, state);
  if (c.pid) parentPort.postMessage({ sSpawn: id, pid: c.pid });
  const wireRead = (stream, which) => {
    const winKey = which === 'stdout' ? 'outWin' : 'errWin';
    const pauseKey = which === 'stdout' ? 'outPaused' : 'errPaused';
    stream.on('data', (chunk) => {
      state[winKey] -= chunk.length;
      parentPort.postMessage({ sData: id, which, data: chunk });
      if (state[winKey] <= 0 && !state[pauseKey]) {
        state[pauseKey] = true;
        stream.pause();
      }
    });
    stream.on('end', () => parentPort.postMessage({ sEnd: id, which }));
    stream.on('error', () => {});
  };
  wireRead(c.stdout, 'stdout');
  wireRead(c.stderr, 'stderr');
  c.stdin.on('error', (e) => parentPort.postMessage({ sInErr: id, err: packErr(e) }));
  c.on('error', (e) => {
    streamKids.delete(id);
    parentPort.postMessage({ sErr: id, err: packErr(e) });
  });
  c.on('exit', (code, signal) => {
    parentPort.postMessage({ sExit: id, code, signal });
  });
  c.on('close', (code, signal) => {
    streamKids.delete(id);
    parentPort.postMessage({ sClose: id, code, signal });
  });
}
parentPort.on('message', (m) => {
  if (m.sSpawn !== undefined) return startStream(m);
  if (m.sIn !== undefined) {
    const st = streamKids.get(m.sIn);
    if (!st || !st.c.stdin || st.c.stdin.destroyed || !st.c.stdin.writable) {
      parentPort.postMessage({ sInErr: m.sIn, seq: m.seq, err: { message: 'write EPIPE', code: 'EPIPE' } });
      return;
    }
    const buf = Buffer.isBuffer(m.data) ? m.data : Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength);
    try {
      const ok = st.c.stdin.write(buf);
      if (ok) parentPort.postMessage({ sInAck: m.sIn, seq: m.seq });
      else st.c.stdin.once('drain', () => parentPort.postMessage({ sInAck: m.sIn, seq: m.seq }));
    } catch (e) {
      parentPort.postMessage({ sInErr: m.sIn, seq: m.seq, err: packErr(e) });
    }
    return;
  }
  if (m.sInEnd !== undefined) {
    const st = streamKids.get(m.sInEnd);
    if (!st || !st.c.stdin || st.c.stdin.destroyed) {
      parentPort.postMessage({ sInEnded: m.sInEnd });
      return;
    }
    st.c.stdin.end(() => parentPort.postMessage({ sInEnded: m.sInEnd }));
    return;
  }
  if (m.sCredit !== undefined) {
    const st = streamKids.get(m.sCredit);
    if (!st) return;
    const isOut = m.which === 'stdout';
    const winKey = isOut ? 'outWin' : 'errWin';
    const pauseKey = isOut ? 'outPaused' : 'errPaused';
    st[winKey] += m.bytes;
    if (st[winKey] > 0 && st[pauseKey]) {
      st[pauseKey] = false;
      (isOut ? st.c.stdout : st.c.stderr).resume();
    }
    return;
  }
  if (m.sKill !== undefined) {
    const st = streamKids.get(m.sKill);
    if (st) killTreeAsync(st.c, m.signal);
    return;
  }
  if (m.launch !== undefined) return launch(m);
  if (m.kill !== undefined) {
    const c = kids.get(m.kill);
    if (c) c.kill();
    return;
  }
  let c;
  const done = (err, stdout, stderr) => {
    kids.delete(m.id);
    parentPort.postMessage({ id: m.id, err: err ? { message: err.message, code: err.code, signal: err.signal, killed: err.killed } : null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  };
  try {
    const hasInput = m.input !== undefined;
    const opts = { windowsHide: true, ...m.opts };
    c = opts.detached ? groupExec(spawn, m.cmd, m.args, hasInput ? { ...opts, input: m.input } : opts, done) : execFile(m.cmd, m.args, opts, done);
    if (hasInput && !m.opts.detached && c.stdin) {
      c.stdin.on('error', () => {});
      c.stdin.end(m.input);
    }
  } catch (e) {
    return done(e, '', '');
  }
  kids.set(m.id, c);
  // The program's pid, so the main side can end it if this thread dies first: its timeout timer would die with the thread.
  if (c.pid) parentPort.postMessage({ started: m.id, pid: c.pid });
});
// w6639: an agent host, detached, its output appended to its log and its start written to its stdin (launchDetached).
// w11342: its folder setup (rmSync, mkdirSync, initial files) runs here too, before opening its log and spawning it.
function applySetup(s) {
  if (!s) return;
  if (s.keep) {
    try {
      // sync-ok: the spawn thread, one step with the removal below
      fs.mkdirSync(path.dirname(s.keep.to), { recursive: true });
      for (let left = 3; ; left--) {
        try {
          // sync-ok: the spawn thread, one step with the removal below
          fs.renameSync(s.keep.from, s.keep.to);
          break;
        } catch (e) {
          if (e.code === 'ENOENT' || !left) throw e;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // Windows: a scanner may hold it for a moment
        }
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('the unsent text in ' + s.keep.from + ' could not be put aside: ' + e.message);
    }
  }
  if (s.cleanDir) {
    try {
      fs.rmSync(s.cleanDir, { recursive: true, force: true, ...(s.retryRemove ? { maxRetries: 3, retryDelay: 100 } : {}) });
    } catch (e) {
      throw new Error(s.rmBusy ? s.rmBusy.replace('{err}', e.message) : e.message);
    }
    fs.mkdirSync(s.cleanDir, { recursive: true });
  }
  if (s.files) for (const f of s.files) fs.writeFileSync(f.path, f.data);
  if (s.append) for (const a of s.append) fs.appendFileSync(a.path, a.data);
}
function launch(m) {
  let log;
  try {
    applySetup(m.setup);
    log = fs.openSync(m.log, 'a');
    const c = spawn(m.cmd, m.args, { cwd: m.cwd, detached: true, stdio: ['pipe', log, log], windowsHide: true, env: m.env });
    c.on('error', () => undefined);
    c.stdin.on('error', () => undefined);
    c.stdin.end(m.input);
    c.unref();
    if (!c.pid) throw new Error(m.noPid);
    parentPort.postMessage({ launched: m.launch, pid: c.pid });
  } catch (e) {
    parentPort.postMessage({ launched: m.launch, err: e.message });
  } finally {
    if (log !== undefined) try { fs.closeSync(log); } catch {}
  }
}
`;

/**
 * execFile's options that cross to the thread (structured clone; `signal` stays here and aborting is a message). The
 * environment is always sent whole: the thread's own process.env is a copy from when it started, and the daemon changes its own.
 */
export interface ThreadExecOptions {
  cwd?: string;
  timeout?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  windowsHide?: boolean;
  encoding?: BufferEncoding;
  signal?: AbortSignal;
  killSignal?: NodeJS.Signals;
  /** w6784: the probe guard's kind for a timed program (server/probeGuard.ts); default: its program, arguments and folder. */
  probe?: string;
  /** Start it as a process group of its own (a Mac or Linux), so it can be ended with all it started (w5616). */
  detached?: boolean;
  /** Written to stdin and closed (w9564: gitWithInput off the event loop). */
  input?: string;
  /** Told the program's pid once it started (w5616: the ffu slot lease kills a run's whole tree, not the program alone). Stays on this side. */
  onPid?: (pid: number) => void;
}

export type ExecCallback = (err: (Error & { code?: number | string; signal?: string | null; killed?: boolean }) | null, stdout: string, stderr: string) => void;

/** A thread that died this many times within DEATH_WINDOW_MS is given up: programs start on the calling thread again. */
const MAX_DEATHS = 3;
const DEATH_WINDOW_MS = 60_000;

let enabled: SpawnMode = false;
let worker: Carrier | undefined;
let nextId = 1;
/** w11567: each callback here is bound to its caller's project (projectRun.ts): the thread's answers come in the project's that made it. */
const pending = new Map<number, ExecCallback>();
/** The pids of pending programs, by call id: a thread that dies leaves them running, with no timeout left to end them. */
const pids = new Map<number, number>();
/** w6639: detached starts waiting for their pid, by call id. A thread that dies answers them an error; their hosts are left be. */
const launches = new Map<number, (err: Error | null, pid: number) => void>();
/** w6784: each pending program's pid goes to its probe guard ticket too, by call id. */
const starts = new Map<number, (pid: number) => void>();
/** w11864: long-lived streaming processes (agents) running on the spawn carrier, by call id. */
const streams = new Map<number, { handle: (m: StreamMsg) => void; crash: (why: string) => void }>();
/** w11864: pids of live streaming processes, so a carrier crash or portal exit leaves no orphan. */
const streamPids = new Map<number, number>();
let streamExitHooked = false;
let deaths: number[] = [];
let say: (line: string) => void = (l) => console.warn(l);

interface PackedErr {
  message: string;
  code?: number | string;
  errno?: number;
  syscall?: string;
  path?: string;
}

interface StreamMsg {
  sSpawn?: number;
  sData?: number;
  sEnd?: number;
  sInAck?: number;
  sInEnded?: number;
  sInErr?: number;
  sErr?: number;
  sExit?: number;
  sClose?: number;
  pid?: number;
  which?: 'stdout' | 'stderr';
  data?: Uint8Array;
  seq?: number;
  code?: number | null;
  signal?: NodeJS.Signals | null;
  err?: PackedErr;
}

function maybeUnref(w: Carrier) {
  if (!pending.size && !launches.size && !streams.size) w.unref();
}

function killPidTreeOnExit(pid: number) {
  if (process.platform === 'win32') {
    try {
      // sync-ok: process.on('exit') handler where async calls cannot run; prevents orphan agent processes
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // fall through to process.kill
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

function ensureStreamExitHook() {
  if (streamExitHooked) return;
  streamExitHooked = true;
  process.prependListener('exit', () => {
    for (const pid of streamPids.values()) killPidTreeOnExit(pid);
    streamPids.clear();
  });
}

/**
 * Turn the thread on (the daemon and the portal, at start) or off; `log` gets its one-off lines. true is 'thread'. Off:
 * execFileOffThread is execFile. The thread or helper itself starts with the first program.
 */
export function useSpawnThread(on: boolean | SpawnMode, log?: (line: string) => void) {
  const mode = on === true ? 'thread' : on;
  if (log) say = log;
  if (mode !== enabled) stopThread();
  enabled = mode;
}

/** Whether programs start on the thread now (tests, and the daemon's start line). */
export function spawnThreadOn(): boolean {
  return enabled !== false;
}

/** The mode in force: 'process' tells hostProbe.ts to leave this process for its probes too. */
export function spawnMode(): SpawnMode {
  return enabled;
}

function stopThread() {
  const w = worker;
  worker = undefined;
  if (w) void w.terminate();
  settle('the spawn thread was turned off');
}

/**
 * Answer the pending programs -1 and end the ones still running. Ending them is what execFile's own timeout or abort would
 * have done (child.kill(): SIGTERM, on Windows TerminateProcess), so a git left running cannot hold index.lock forever.
 */
function settle(why: string) {
  for (const pid of pids.values()) {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
  pids.clear();
  const err = Object.assign(new Error(`spawn thread ended (${why}); the program's result is unknown`), { code: -1 });
  const cbs = [...pending.values()];
  pending.clear();
  for (const cb of cbs) cb(err, '', '');
  // A detached start is not ended: if it started, it is a host meant to outlive this thread (the host watch looks after it).
  const starts = [...launches.values()];
  launches.clear();
  for (const cb of starts) cb(err, 0);
  // w11864: end live streaming processes (agents) whose carrier died, so no orphan is left behind.
  const sPids = [...streamPids.values()];
  streamPids.clear();
  for (const pid of sPids) {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
  const sHandlers = [...streams.values()];
  streams.clear();
  for (const h of sHandlers) h.crash(why);
}

function lost(why: string) {
  worker = undefined;
  const now = Date.now();
  deaths = [...deaths.filter((t) => now - t < DEATH_WINDOW_MS), now];
  settle(why);
  if (deaths.length >= MAX_DEATHS) {
    enabled = false;
    say(`spawn thread: ended ${deaths.length} times in ${DEATH_WINDOW_MS / 1000} s (last: ${why}); programs start on the main thread again (w6077)`);
  } else say(`spawn thread: ended (${why}); a new one starts with the next program (w6077)`);
}

function thread(): Carrier | undefined {
  if (worker || !enabled) return worker;
  try {
    const w: Carrier = startCarrier(enabled, THREAD, (m: StreamMsg & { launched?: number; started?: number; pid?: number; id: number; err: { message: string; code?: number | string; signal?: string | null; killed?: boolean } | null; stdout: string; stderr: string }) => {
      const sid = m.sSpawn ?? m.sData ?? m.sEnd ?? m.sInAck ?? m.sInEnded ?? m.sInErr ?? m.sErr ?? m.sExit ?? m.sClose;
      if (sid !== undefined) {
        streams.get(sid)?.handle(m);
        return;
      }
      if (m.launched !== undefined) {
        const cb = launches.get(m.launched);
        launches.delete(m.launched);
        maybeUnref(w);
        cb?.(m.err ? new Error(m.err as unknown as string) : null, m.pid ?? 0);
        return;
      }
      if (m.started !== undefined) {
        if (m.pid && pending.has(m.started)) pids.set(m.started, m.pid);
        if (m.pid) starts.get(m.started)?.(m.pid);
        return;
      }
      const cb = pending.get(m.id);
      pids.delete(m.id);
      if (!cb) return;
      pending.delete(m.id);
      maybeUnref(w);
      cb(m.err ? Object.assign(new Error(m.err.message), { code: m.err.code, signal: m.err.signal, killed: m.err.killed }) : null, m.stdout, m.stderr);
    }, (why) => worker === w && lost(why));
    w.unref();
    worker = w;
    return w;
  } catch (e) {
    enabled = false;
    say(`spawn thread: could not start (${(e as Error).message}); programs start on the main thread (w6077)`);
    return undefined;
  }
}

/**
 * execFile, with the program started on the spawn thread when it is on (useSpawnThread). The callback gets what execFile's
 * would: stdout and stderr as strings, and an error whose code is the exit status (or a string such as ENOENT), with signal
 * and killed. Aborting `signal` kills the program, as execFile does. One difference: where execFile throws at once (an argument
 * with a null byte, ERR_INVALID_ARG_VALUE), the thread answers that error through the callback instead (run() then answers
 * code -1, as its "never throws" promises). A thread that dies ends its running programs and answers them code -1.
 */
export function execFileOffThread(cmd: string, args: string[], opts: ThreadExecOptions, outer: ExecCallback): void {
  const { probe, onPid, input, ...execOpts } = opts;
  // w6784: a timed program is a probe of a kind; while one of its kind lingers past its kill, the guard warns (or refuses).
  let answered = false;
  const cb: ExecCallback = (err, stdout, stderr) => {
    if (answered) return;
    answered = true;
    outer(err, stdout, stderr);
  };
  const guard = probeBegin({
    cmd,
    args,
    cwd: execOpts.cwd,
    timeoutMs: execOpts.timeout,
    probe,
    onLinger: () => cb(Object.assign(new Error(`${cmd}: still running past its ${Math.round((execOpts.timeout ?? 0) / 1000)} s timeout's kill (w6784's probe guard)`), { code: undefined, signal: 'SIGTERM', killed: true }), '', ''),
  });
  if (guard.refused !== undefined) {
    const err = Object.assign(new Error(`${cmd}: ${guard.refused}`), { code: -1, signal: null, killed: false });
    queueMicrotask(() => cb(err, '', err.message));
    return;
  }
  const ticket = guard.ticket;
  const w = enabled ? thread() : undefined;
  if (!w) {
    let child: ReturnType<typeof execFile>;
    try {
      const after = (err: unknown, stdout: unknown, stderr: unknown) => {
        ticket.done();
        cb(err as Parameters<ExecCallback>[0], String(stdout), String(stderr));
      };
      const opts = { windowsHide: true, ...execOpts };
      child = opts.detached
        ? groupExec(spawn, cmd, args, input !== undefined ? { ...opts, input } : opts, after)
        : execFile(cmd, args, { ...opts, encoding: opts.encoding ?? 'utf8' }, after);
      if (input !== undefined && !execOpts.detached && child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(input);
      }
    } catch (e) {
      ticket.done();
      throw e;
    }
    ticket.pid(child.pid);
    if (child.pid) onPid?.(child.pid);
    return;
  }
  const { signal, ...rest } = execOpts;
  const id = nextId++;
  let settled = false;
  starts.set(id, AsyncResource.bind((pid: number) => {
    ticket.pid(pid);
    onPid?.(pid);
  }));
  const finish: ExecCallback = (err, stdout, stderr) => {
    ticket.done();
    starts.delete(id);
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', abort);
    // execFile answers an abort with an AbortError (code ABORT_ERR, no signal), not the kill's SIGTERM: the same here.
    if (err && signal?.aborted) err = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
    cb(err, stdout, stderr);
  };
  const abort = () => w.postMessage({ kill: id });
  pending.set(id, AsyncResource.bind(finish));
  w.ref();
  countSpawn(cmd);
  try {
    w.postMessage({ id, cmd, args, opts: { ...rest, env: { ...(rest.env ?? process.env) }, encoding: rest.encoding ?? 'utf8' }, ...(input !== undefined ? { input } : {}) });
  } catch (e) {
    pending.delete(id);
    maybeUnref(w);
    finish(Object.assign(new Error(`spawn thread: ${(e as Error).message}`), { code: -1 }), '', '');
    return;
  }
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
}

/** execFileOffThread as a promise, answering as promisify(execFile) does: the error carries stdout and stderr (w9235). */
export function execFileOffThreadP(cmd: string, args: string[], opts: ThreadExecOptions = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFileOffThread(cmd, args, opts, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout, stderr })));
  });
}

/** Tests: end the thread as a crash would (its pending programs answer code -1, the next one starts a new thread). */
export function endSpawnThreadForTest(): Promise<unknown> | undefined {
  return worker?.terminate();
}

/** w11342: host folder file setup run on the spawn thread right before opening its log and spawning the host. */
export interface DetachedSetup {
  /** A file of `cleanDir` moved out of it first (text the portal may not have, w11647). */
  keep?: { from: string; to: string };
  /** Folder removed (if present) and made fresh before writing `files`. */
  cleanDir?: string;
  /** Retry the removal on Windows while a keep-open tail handle may still be closing (w6639). */
  retryRemove?: boolean;
  /** Error message template when removing `cleanDir` fails (`{err}` is replaced by the system error). */
  rmBusy?: string;
  /** Files written after `cleanDir` is made, in order. */
  files?: { path: string; data: string }[];
  /** Lines appended after `files` (e.g. a warning in host.log before the host opens it). */
  append?: { path: string; data: string }[];
}

/** What launchDetached starts: `cmd args` in `cwd`, its stdout and stderr appended to `log`, `input` written to its stdin. */
export interface DetachedStart {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  log: string;
  input: string;
  /** The error's message when no pid comes back. */
  noPid: string;
  /** w11342: host folder setup run on the spawn thread right before spawning. */
  setup?: DetachedSetup;
}

/** Runs `s` on the calling thread (the spawn thread off, or a test that mocks `HostDeps.launch`). */
export function applyDetachedSetup(s?: DetachedSetup): void {
  if (!s) return;
  if (s.keep) {
    try {
      // sync-ok: the spawn thread, one step with the removal below
      fs.mkdirSync(path.dirname(s.keep.to), { recursive: true });
      for (let left = 3; ; left--) {
        try {
          // sync-ok: the spawn thread, one step with the removal below
          fs.renameSync(s.keep.from, s.keep.to);
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT' || !left) throw e;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // Windows: a scanner may hold it for a moment
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('the unsent text in ' + s.keep.from + ' could not be put aside: ' + (e as Error).message);
    }
  }
  if (s.cleanDir) {
    try {
      fs.rmSync(s.cleanDir, { recursive: true, force: true, ...(s.retryRemove ? { maxRetries: 3, retryDelay: 100 } : {}) });
    } catch (e) {
      throw new Error(s.rmBusy ? s.rmBusy.replace('{err}', (e as Error).message) : (e as Error).message);
    }
    fs.mkdirSync(s.cleanDir, { recursive: true });
  }
  if (s.files) for (const f of s.files) fs.writeFileSync(f.path, f.data);
  if (s.append) for (const a of s.append) fs.appendFileSync(a.path, a.data);
}

/** Starts it on the calling thread (the thread off, or as a fallback): what launchHost did before w6639. */
export function launchDetachedHere(s: DetachedStart): number {
  applyDetachedSetup(s.setup);
  const log = fs.openSync(s.log, 'a');
  try {
    const child = spawn(s.cmd, s.args, { cwd: s.cwd, detached: true, stdio: ['pipe', log, log], windowsHide: true, env: s.env });
    child.on('error', () => undefined);
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(s.input);
    child.unref();
    if (!child.pid) throw new Error(s.noPid);
    return child.pid;
  } finally {
    fs.closeSync(log);
  }
}

/**
 * w6639: a detached program (an agent host) started from the spawn thread: on BEAST its start held the daemon's loop 24.7 s
 * (2026-11-27 23:55Z, launchHost) and 14.7 s. Answers its pid. With the thread off, the start runs here and the answer is the
 * same number, synchronously (no promise). A thread that dies before answering answers an error; the program, if it started,
 * is not ended, as a host must outlive the daemon.
 */
export function launchDetached(s: DetachedStart): number | Promise<number> {
  const w = enabled ? thread() : undefined;
  if (!w) return launchDetachedHere(s);
  const id = nextId++;
  return new Promise<number>((resolve, reject) => {
    launches.set(id, (err, pid) => (err ? reject(err) : resolve(pid)));
    w.ref();
    try {
      w.postMessage({ launch: id, cmd: s.cmd, args: s.args, cwd: s.cwd, env: { ...s.env }, log: s.log, input: s.input, noPid: s.noPid, ...(s.setup ? { setup: s.setup } : {}) });
    } catch (e) {
      launches.delete(id);
      maybeUnref(w);
      reject(new Error(`spawn thread: ${(e as Error).message}`));
    }
  });
}

/** w11864: options for a long-lived streaming process started on the spawn carrier (spawnOffThread). */
export interface ThreadSpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  windowsHide?: boolean;
  signal?: AbortSignal;
  /** Optional credential written to an extra pipe descriptor on POSIX (e.g. fd 3 for tokenPipeSpawner). */
  credentialFd?: { fd: number; secret: string };
}

/** w11864: a ChildProcess-like handle backed by the spawn carrier, satisfying both the Agent SDK's SpawnedProcess and agyQuery's ChildProcess usage. */
export interface OffThreadChild extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly pid: number | undefined;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

const CREDIT_BATCH = 64 * 1024;

function unpackErr(e: PackedErr): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(e.message);
  if (e.code !== undefined) err.code = String(e.code);
  if (e.errno !== undefined) err.errno = e.errno;
  if (e.syscall !== undefined) err.syscall = e.syscall;
  if (e.path !== undefined) err.path = e.path;
  return err;
}

/**
 * w11864: spawns a long-lived process with live piped stdin/stdout/stderr on the spawn carrier (worker thread or helper process),
 * keeping slow OS process creation (CreateProcess on Windows, fork on Linux) off the portal's main thread. Preserves strict
 * FIFO stream ordering, credit-based back-pressure on stdout/stderr, drain-based back-pressure on stdin, full process-tree
 * kill on Windows, and orphan-free shutdown on portal exit or carrier crash. Falls back to direct spawn when the spawn thread
 * is off.
 */
export function spawnOffThread(cmd: string, args: string[], opts: ThreadSpawnOptions = {}): OffThreadChild {
  const w = enabled ? thread() : undefined;
  if (!w) {
    const stdio: ('pipe' | 'ignore')[] = ['pipe', 'pipe', 'pipe'];
    if (opts.credentialFd) {
      while (stdio.length < opts.credentialFd.fd) stdio.push('ignore');
      stdio[opts.credentialFd.fd] = 'pipe';
    }
    const c = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: opts.windowsHide ?? true, signal: opts.signal, stdio });
    if (opts.credentialFd) {
      const p = c.stdio[opts.credentialFd.fd] as NodeJS.WritableStream | null | undefined;
      if (p) {
        (p as unknown as { on(e: 'error', f: () => void): void }).on('error', () => {});
        p.end(opts.credentialFd.secret);
      }
    }
    return c as unknown as OffThreadChild;
  }

  const id = nextId++;
  let pid: number | undefined;
  let killed = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let exited = false;
  let dead = false;

  const writeCbs = new Map<number, (err?: Error | null) => void>();
  let writeSeq = 1;
  let finalCb: ((err?: Error | null) => void) | undefined;

  const stdin = new Writable({
    write(chunk, _encoding, cb) {
      if (exited || dead) {
        cb(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        return;
      }
      const seq = writeSeq++;
      writeCbs.set(seq, cb);
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      try {
        w.postMessage({ sIn: id, seq, data: buf });
      } catch (e) {
        writeCbs.delete(seq);
        cb(e as Error);
      }
    },
    final(cb) {
      if (exited || dead) {
        cb();
        return;
      }
      finalCb = cb;
      try {
        w.postMessage({ sInEnd: id });
      } catch {
        finalCb = undefined;
        cb();
      }
    },
  });

  const makeReadable = (which: 'stdout' | 'stderr') => {
    let pendingCredit = 0;
    let paused = false;
    let ended = false;
    const flushCredit = (force: boolean) => {
      if (ended || exited || dead || pendingCredit === 0) return;
      if (force || pendingCredit >= CREDIT_BATCH) {
        const bytes = pendingCredit;
        pendingCredit = 0;
        try {
          w.postMessage({ sCredit: id, which, bytes });
        } catch {
          // carrier closing
        }
      }
    };
    const stream = new Readable({
      read() {
        paused = false;
        flushCredit(true);
      },
    });
    return {
      stream,
      pushData(data: Uint8Array) {
        if (ended) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        const ok = stream.push(buf);
        pendingCredit += buf.length;
        if (ok && !paused) flushCredit(false);
        else paused = true;
      },
      end() {
        if (ended) return;
        ended = true;
        stream.push(null);
      },
    };
  };

  const out = makeReadable('stdout');
  const errOut = makeReadable('stderr');

  const ev = new EventEmitter();
  const child = Object.defineProperties(ev, Object.getOwnPropertyDescriptors({
    stdin,
    stdout: out.stream,
    stderr: errOut.stream,
    get pid() {
      return pid;
    },
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
      if (exited || dead) return false;
      killed = true;
      try {
        w.postMessage({ sKill: id, signal });
      } catch {
        return false;
      }
      return true;
    },
  })) as OffThreadChild;

  const onAbort = () => {
    child.kill('SIGTERM');
  };

  const failPendingWrites = (e: Error) => {
    const cbs = [...writeCbs.values()];
    writeCbs.clear();
    for (const cb of cbs) cb(e);
    if (finalCb) {
      const f = finalCb;
      finalCb = undefined;
      f(e);
    }
  };

  const finishCleanup = () => {
    opts.signal?.removeEventListener('abort', onAbort);
    streamPids.delete(id);
    streams.delete(id);
    maybeUnref(w);
  };

  const handle = AsyncResource.bind((m: StreamMsg) => {
    if (m.sSpawn !== undefined) {
      pid = m.pid;
      if (pid !== undefined) {
        streamPids.set(id, pid);
        ensureStreamExitHook();
      }
      ev.emit('spawn');
      return;
    }
    if (m.sData !== undefined && m.data !== undefined) {
      if (m.which === 'stdout') out.pushData(m.data);
      else errOut.pushData(m.data);
      return;
    }
    if (m.sEnd !== undefined) {
      if (m.which === 'stdout') out.end();
      else errOut.end();
      return;
    }
    if (m.sInAck !== undefined && m.seq !== undefined) {
      const cb = writeCbs.get(m.seq);
      if (cb) {
        writeCbs.delete(m.seq);
        cb(null);
      }
      return;
    }
    if (m.sInEnded !== undefined) {
      const f = finalCb;
      finalCb = undefined;
      f?.(null);
      return;
    }
    if (m.sInErr !== undefined && m.err) {
      const e = unpackErr(m.err);
      if (m.seq !== undefined) {
        const cb = writeCbs.get(m.seq);
        if (cb) {
          writeCbs.delete(m.seq);
          cb(e);
          return;
        }
      }
      if (writeCbs.size > 0) {
        failPendingWrites(e);
      } else if (stdin.listenerCount('error') > 0) {
        stdin.emit('error', e);
      }
      return;
    }
    if (m.sErr !== undefined && m.err) {
      dead = true;
      finishCleanup();
      const e = unpackErr(m.err);
      failPendingWrites(e);
      out.end();
      errOut.end();
      ev.emit('error', e);
      return;
    }
    if (m.sExit !== undefined) {
      exited = true;
      exitCode = m.code ?? null;
      signalCode = m.signal ?? null;
      opts.signal?.removeEventListener('abort', onAbort);
      streamPids.delete(id);
      ev.emit('exit', exitCode, signalCode);
      return;
    }
    if (m.sClose !== undefined) {
      exited = true;
      if (exitCode === null && signalCode === null) {
        exitCode = m.code ?? null;
        signalCode = m.signal ?? null;
      }
      finishCleanup();
      out.end();
      errOut.end();
      if (finalCb) {
        const f = finalCb;
        finalCb = undefined;
        f(null);
      }
      failPendingWrites(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      ev.emit('close', exitCode, signalCode);
    }
  });

  const crash = AsyncResource.bind((why: string) => {
    if (dead || exited) return;
    dead = true;
    exited = true;
    signalCode = 'SIGKILL';
    opts.signal?.removeEventListener('abort', onAbort);
    const e = new Error(`spawn thread ended (${why})`);
    failPendingWrites(e);
    out.end();
    errOut.end();
    if (ev.listenerCount('error') > 0) ev.emit('error', e);
    ev.emit('exit', null, 'SIGKILL');
    ev.emit('close', null, 'SIGKILL');
  });

  if (opts.signal?.aborted) {
    dead = true;
    queueMicrotask(() => {
      const e = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      out.end();
      errOut.end();
      ev.emit('error', e);
    });
    return child;
  }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.env ?? process.env)) if (v !== undefined) env[k] = v;

  streams.set(id, { handle, crash });
  w.ref();
  countSpawn(cmd);
  try {
    w.postMessage({
      sSpawn: id,
      cmd,
      args,
      cwd: opts.cwd,
      env,
      windowsHide: opts.windowsHide ?? true,
      ...(opts.credentialFd ? { credFd: opts.credentialFd } : {}),
    });
  } catch (e) {
    dead = true;
    finishCleanup();
    queueMicrotask(() => {
      out.end();
      errOut.end();
      ev.emit('error', new Error(`spawn thread: ${(e as Error).message}`));
    });
    return child;
  }

  if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
  return child;
}
