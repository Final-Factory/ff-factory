import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { run } from './proc.ts';
import { runOffThread } from './hostProbe.ts';
import { endSpawnThreadForTest, execFileOffThread, execFileOffThreadP, portalSpawnMode, spawnOffThread, spawnThreadOn, useSpawnThread } from './spawnThread.ts';

const node = process.execPath;
/** Node copies NODE_V8_COVERAGE into any child whose env lacks it (w906); children killed mid-exit would write truncated coverage JSON. */
const noCovEnv = (): NodeJS.ProcessEnv => ({ ...process.env, NODE_V8_COVERAGE: '' });
/** The daemon's worker thread and the Linux portal's helper process (w10867): the same code, held to the same answers. */
const MODES = ['thread', 'process'] as const;
/** What `f` answers with programs started on this thread, then from a worker thread and a helper process, which must agree. */
const both = async <T>(f: () => Promise<T>, same = true): Promise<[T, T]> => {
  useSpawnThread(false);
  const off = await f();
  const on: T[] = [];
  for (const mode of MODES) {
    useSpawnThread(mode, () => {});
    try {
      on.push(await f());
    } finally {
      useSpawnThread(false);
    }
  }
  if (same) assert.deepEqual(on[1], on[0], 'the helper process answers as the thread does');
  return [off, on[1]!];
};

test('w6077: a program run from the spawn thread answers as execFile does: code, stdout, stderr', async () => {
  const [off, on] = await both(() => run(node, ['-e', "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"]));
  assert.deepEqual(on, off);
  assert.equal(on.code, 3);
  assert.equal(on.stdout, 'out');
  assert.equal(on.stderr, 'err');
});

test('w6077: the environment and folder given reach the program', async () => {
  const [off, on] = await both(() => run(node, ['-e', 'process.stdout.write(process.env.W6077 + " " + process.cwd())'], { env: { ...process.env, W6077: 'yes' }, cwd: process.cwd() }));
  assert.deepEqual(on, off);
  assert.equal(on.stdout, `yes ${process.cwd()}`);
});

test('w6077: a program that cannot start answers code -1 with the reason, on the thread too', async () => {
  const [off, on] = await both(() => run('no-such-program-w6077', []));
  assert.equal(off.code, -1);
  assert.equal(on.code, -1);
  assert.match(on.stderr, /ENOENT/);
});

test('w6077: a timeout kills the program and says so, on the thread too', async () => {
  const [off, on] = await both(() => run(node, ['-e', 'setTimeout(() => {}, 20000)'], { timeoutMs: 300 }));
  assert.equal(on.code, -1);
  assert.equal(on.timedOut, true);
  assert.equal(on.timedOut, off.timedOut);
  assert.equal(on.signal, off.signal);
});

test('w6077: aborting kills the program, with the same answer as execFile gives', async () => {
  const go = () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    return run(node, ['-e', 'setTimeout(() => {}, 20000)'], { signal: ac.signal });
  };
  const [off, on] = await both(go);
  assert.equal(on.code, -1);
  assert.equal(on.signal, off.signal);
  assert.equal(on.timedOut, off.timedOut);
  assert.equal(on.stderr, off.stderr);
});

for (const mode of MODES) test(`w6077: a thread that ends answers its programs -1, and the next program gets a new thread (${mode})`, async () => {
  useSpawnThread(mode, () => {});
  try {
    const slow = run(node, ['-e', 'setTimeout(() => {}, 3000)']);
    await new Promise((r) => setTimeout(r, 200));
    await endSpawnThreadForTest();
    const r = await slow;
    assert.equal(r.code, -1);
    assert.match(r.stderr, /spawn thread ended/);
    assert.equal(spawnThreadOn(), true);
    const next = await run(node, ['-e', "process.stdout.write('again')"]);
    assert.equal(next.code, 0);
    assert.equal(next.stdout, 'again');
  } finally {
    useSpawnThread(false);
  }
});

/** Whether the program still runs. On Linux an ended child of the dead thread stays a zombie (state Z) until it is reaped (X for a moment). */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      try {
        return !/^\d+ \(.*\) [ZX]/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
};

for (const mode of MODES) test(`w6077: a thread that ends takes its running programs with it (no orphan left without its timeout) (${mode})`, async () => {
  useSpawnThread(mode, () => {});
  try {
    const pidFile = `${process.env.TMPDIR ?? process.env.TEMP ?? '.'}/w6077-orphan-${process.pid}.txt`;
    const pidTmp = `${pidFile}.tmp`;
    const slow = run(node, ['-e', `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(pidTmp)}, String(process.pid)); fs.renameSync(${JSON.stringify(pidTmp)}, ${JSON.stringify(pidFile)}); setTimeout(() => {}, 20000)`], { timeoutMs: 30_000 });
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    fs.rmSync(pidFile, { force: true });
    assert.ok(pid > 0 && alive(pid), 'the program runs');
    await endSpawnThreadForTest();
    assert.equal((await slow).code, -1);
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(pid), false, 'the program ended with its thread');
  } finally {
    useSpawnThread(false);
  }
});

for (const mode of MODES) test(`w6077: turning the thread off answers the programs still pending (${mode})`, async () => {
  useSpawnThread(mode, () => {});
  const slow = run(node, ['-e', 'setTimeout(() => {}, 3000)']);
  await new Promise((r) => setTimeout(r, 200));
  useSpawnThread(false);
  const r = await slow;
  assert.equal(r.code, -1);
  assert.match(r.stderr, /turned off/);
});

for (const mode of MODES) test(`w6077: a thread that keeps dying is given up: programs start on the calling thread again (${mode})`, async () => {
  const lines: string[] = [];
  useSpawnThread(mode, (l) => lines.push(l));
  try {
    for (let i = 0; i < 3; i++) {
      const p = run(node, ['-e', 'setTimeout(() => {}, 3000)']);
      await new Promise((r) => setTimeout(r, 100));
      await endSpawnThreadForTest();
      await p;
    }
    assert.equal(spawnThreadOn(), false);
    assert.match(lines.at(-1) ?? '', /main thread again/);
    const r = await run(node, ['-e', "process.stdout.write('direct')"]);
    assert.equal(r.stdout, 'direct');
  } finally {
    useSpawnThread(false);
  }
});

test('review w7786 5: a detached start keeps execFile\'s timeout, maxBuffer and abort', { skip: process.platform === 'win32' }, async () => {
  type R = { err: (Error & { code?: unknown; killed?: boolean; name?: string }) | null; stdout: string; ms: number };
  const run = (args: string[], o: { timeout?: number; maxBuffer?: number; signal?: AbortSignal }) =>
    new Promise<R>((resolve) => {
      const t0 = Date.now();
      execFileOffThread(node, args, { detached: true, ...o }, (err, stdout) => resolve({ err: err as R['err'], stdout, ms: Date.now() - t0 }));
    });
  const wait = ['-e', 'setTimeout(() => {}, 60000)'];
  const [tOff, tOn] = await both(() => run(wait, { timeout: 300 }), false);
  for (const r of [tOff, tOn]) {
    assert.equal(r.err?.killed, true, 'the timeout ended it');
    assert.ok(r.ms < 20_000);
  }
  const [bOff, bOn] = await both(() => run(['-e', "process.stdout.write('x'.repeat(5000)); setTimeout(() => {}, 60000)"], { maxBuffer: 100 }), false);
  for (const r of [bOff, bOn]) assert.equal(r.err?.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  // An abort on the calling thread (spawn's own signal) and on the spawn thread (a message).
  for (const thread of [false, ...MODES]) {
    useSpawnThread(thread, () => {});
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 200);
      const r = await run(wait, { signal: ac.signal });
      assert.ok(r.err, `thread ${thread}: aborted`);
      assert.ok(r.ms < 20_000);
    } finally {
      useSpawnThread(false);
    }
  }
});

test('w5616: a detached start answers as execFile does and leads a process group, so a group kill takes what it started', { skip: process.platform === 'win32' }, async () => {
  const start = (args: string[], env?: NodeJS.ProcessEnv) =>
    new Promise<{ code: unknown; stdout: string; stderr: string; pid?: number }>((resolve) => {
      let pid: number | undefined;
      execFileOffThread(node, args, { detached: true, env: env ?? process.env, onPid: (p) => (pid = p) }, (err, stdout, stderr) =>
        resolve({ code: err ? (err as { code?: unknown }).code : 0, stdout, stderr, pid }),
      );
    });
  const [off, on] = await both(() => start(['-e', "process.stdout.write(process.env.W5616 + ''); process.stderr.write('err'); process.exit(3)"], { ...process.env, W5616: 'yes' }), false);
  for (const r of [off, on]) {
    assert.equal(r.code, 3);
    assert.equal(r.stdout, 'yes');
    assert.equal(r.stderr, 'err');
    assert.ok(r.pid);
  }
  // The group: a program that starts a grandchild and waits; a kill of the group ends both (execFile would leave the grandchild).
  const tree = "const k = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); process.stdout.write(String(k.pid)); setTimeout(() => {}, 60000)";
  for (const thread of [false, ...MODES]) {
    useSpawnThread(thread, () => {});
    try {
      let leader = 0;
      const answer = new Promise<string>((resolve) =>
        execFileOffThread(node, ['-e', tree], { detached: true, onPid: (p) => (leader = p) }, (_e, stdout) => resolve(stdout)),
      );
      const until = Date.now() + 10_000;
      while (!leader && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 500));
      process.kill(-leader, 'SIGKILL');
      const kid = Number(await answer);
      assert.ok(kid > 0, `thread ${thread}: the grandchild's pid came back`);
      let alive = true;
      for (let i = 0; i < 50 && alive; i++) {
        try {
          process.kill(kid, 0);
          await new Promise((r) => setTimeout(r, 100));
        } catch {
          alive = false;
        }
      }
      if (alive) process.kill(kid, 'SIGKILL');
      assert.equal(alive, false, `thread ${thread}: the grandchild died with its group`);
    } finally {
      useSpawnThread(false);
    }
  }
});

test('w10867: input reaches the program, and a big answer with every kind of character comes back whole', async () => {
  const text = 'é漢😀\u0000\n'.repeat(400_000);
  const echo = () => new Promise<string>((resolve, reject) => execFileOffThread(node, ['-e', 'process.stdin.pipe(process.stdout)'], { input: text, maxBuffer: 64 << 20 }, (e, out) => (e ? reject(e) : resolve(out))));
  const [off, on] = await both(echo);
  assert.ok(off === text);
  assert.ok(on === text);
});

test('w10867: in process mode a program is started by the helper, not by this process; probes too', async () => {
  useSpawnThread('process', () => {});
  try {
    for (const go of [() => run(node, ['-p', 'process.ppid']), () => runOffThread(node, ['-p', 'process.ppid'], 30_000)]) {
      const r = await go();
      assert.equal(r.code, 0);
      assert.ok(Number(r.stdout) > 0);
      assert.notEqual(Number(r.stdout), process.pid);
    }
  } finally {
    useSpawnThread(false);
  }
});

test('w10867: calls side by side each get their own answer', async () => {
  const [off, on] = await both(() => Promise.all(Array.from({ length: 8 }, (_, i) => run(node, ['-e', `process.stdout.write('${i}'); process.exit(${i})`]))));
  assert.deepEqual(on, off);
  assert.deepEqual(on.map((r) => [r.code, r.stdout]), Array.from({ length: 8 }, (_, i) => [i, String(i)]));
});

for (const mode of MODES) test(`w10867: a token in a program's environment reaches the program and no error or log line (${mode})`, async () => {
  const token = `tok-${'w10867'.repeat(4)}`;
  const env = { ...process.env, GH_TOKEN: token };
  const seen: string[] = [];
  useSpawnThread(mode, (l) => seen.push(l));
  try {
    const got = await run(node, ['-e', 'process.exit(process.env.GH_TOKEN.length === 28 ? 0 : 1)'], { env });
    // The helper itself was started without it, and its command line has none (its environment is what it hands a program).
    if (process.platform === 'linux' && mode === 'process') {
      const up = Number((await run(node, ['-p', 'process.ppid'], { env })).stdout);
      seen.push(fs.readFileSync(`/proc/${up}/environ`, 'utf8'), fs.readFileSync(`/proc/${up}/cmdline`, 'utf8'));
    }
    seen.push(JSON.stringify(await run(node, ['-e', 'process.exit(2)'], { env })), JSON.stringify(await run('no-such-program-w10867', [], { env })));
    seen.push(JSON.stringify(await run(node, ['-e', 'setTimeout(() => {}, 20000)'], { env, timeoutMs: 200 })));
    const slow = run(node, ['-e', 'setTimeout(() => {}, 20000)'], { env });
    await new Promise((r) => setTimeout(r, 200));
    await endSpawnThreadForTest();
    seen.push(JSON.stringify(await slow));
    // Compared as booleans: a failing assertion must not print the token either.
    assert.ok(got.code === 0, 'the program got it');
    assert.ok(seen.length >= 5 && !seen.some((l) => l.includes(token)), 'the token is in an error or a log line');
  } finally {
    useSpawnThread(false);
  }
});

test('w10867: where the portal starts its programs', () => {
  assert.equal(portalSpawnMode({}, 'linux', false), 'process');
  assert.equal(portalSpawnMode({}, 'linux', true), 'thread');
  assert.equal(portalSpawnMode({}, 'win32', false), 'thread');
  assert.equal(portalSpawnMode({}, 'darwin', false), 'thread');
  assert.equal(portalSpawnMode({ FF_SPAWN_THREAD: 'off' }, 'linux', false), false);
  assert.equal(portalSpawnMode({ FF_SPAWN_THREAD: 'thread' }, 'linux', false), 'thread');
  assert.equal(portalSpawnMode({ FF_SPAWN_THREAD: 'process' }, 'win32', true), 'process');
});

test('w9235: the promise answers as promisify(execFile) does, and a failure carries its output', async () => {
  const [off, on] = await both(async () => {
    const ok = await execFileOffThreadP(node, ['-e', "process.stdout.write('out')"]);
    const bad = await execFileOffThreadP(node, ['-e', "process.stderr.write('why'); process.exit(3)"]).catch((e) => ({ code: e.code, stderr: e.stderr }));
    return { ok, bad };
  });
  assert.deepEqual(on, off);
  assert.deepEqual(on, { ok: { stdout: 'out', stderr: '' }, bad: { code: 3, stderr: 'why' } });
});

test("w9235: the machine config check starts no program on the daemon's own loop", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w9235-writers-'));
  const file = path.join(dir, 'machine.json');
  fs.writeFileSync(file, '{}');
  const real = childProcess.execFile;
  const started: string[] = [];
  childProcess.execFile = ((cmd: string) => {
    started.push(cmd);
    throw new Error(`${cmd} started on the loop`);
  }) as unknown as typeof real;
  syncBuiltinESMExports();
  useSpawnThread('thread', () => {});
  try {
    const { machineConfigWriters, WRITERS_UNREAD } = { ...(await import('../machine/machineConfigWriters.ts')), ...(await import('../shared/machineConfig.ts')) };
    const said = await machineConfigWriters(file);
    assert.deepEqual(started, []);
    assert.ok(!said?.startsWith(WRITERS_UNREAD), said ?? 'no writer found');
  } finally {
    useSpawnThread(false);
    childProcess.execFile = real;
    syncBuiltinESMExports();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of MODES) test(`w11864: spawnOffThread preserves strict stdin/stdout/stderr ordering and exit code (${mode})`, async () => {
  useSpawnThread(mode, () => {});
  try {
    const child = spawnOffThread(node, [
      '-e',
      `let buf = '';
       process.stdin.on('data', (c) => {
         buf += c.toString('utf8');
         let i;
         while ((i = buf.indexOf('\\n')) >= 0) {
           const line = buf.slice(0, i);
           buf = buf.slice(i + 1);
           process.stdout.write('out:' + line + '\\n');
           process.stderr.write('err:' + line + '\\n');
         }
       });
       process.stdin.on('end', () => { process.exitCode = 7; });`,
    ], { env: noCovEnv() });
    const spawned = new Promise<number>((r) => child.once('spawn', () => r(child.pid!)));
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
    const closed = new Promise<number | null>((r) => child.once('close', (code) => r(code)));
    for (let i = 0; i < 200; i++) child.stdin.write(`line-${i}\n`);
    child.stdin.end();
    const [pid, code] = await Promise.all([spawned, closed]);
    assert.ok(pid > 0, 'spawn event reports child pid');
    assert.equal(code, 7);
    assert.equal(child.exitCode, 7);
    const outLines = out.trim().split('\n');
    const errLines = err.trim().split('\n');
    assert.equal(outLines.length, 200);
    assert.equal(errLines.length, 200);
    for (let i = 0; i < 200; i++) {
      assert.equal(outLines[i], `out:line-${i}`);
      assert.equal(errLines[i], `err:line-${i}`);
    }
  } finally {
    useSpawnThread(false);
  }
});

for (const mode of MODES) test(`w11864: spawnOffThread applies back-pressure on stdout without losing or reordering data (${mode})`, async () => {
  useSpawnThread(mode, () => {});
  try {
    // Child writes 1024 chunks of 1 KiB (1 MiB total), numbered so any drop or reorder is detected.
    const child = spawnOffThread(node, [
      '-e',
      `let i = 0;
       function pump() {
         while (i < 1024) {
           const chunk = String(i).padStart(6, '0') + ':' + 'a'.repeat(1016) + '\\n';
           i++;
           if (!process.stdout.write(chunk)) {
             process.stdout.once('drain', pump);
             return;
           }
         }
         process.stdout.end();
       }
       pump();`,
    ], { env: noCovEnv() });
    // Pause consumer for 250 ms so the 256 KiB credit window fills and pauses the worker stream.
    child.stdout.pause();
    await new Promise((r) => setTimeout(r, 250));
    const chunks: Buffer[] = [];
    const done = new Promise<void>((r) => child.stdout.once('end', () => r()));
    child.stdout.on('data', (b: Buffer) => chunks.push(b));
    child.stdout.resume();
    await done;
    const text = Buffer.concat(chunks).toString('utf8');
    const lines = text.trimEnd().split('\n');
    assert.equal(lines.length, 1024);
    assert.equal(lines[0].slice(0, 6), '000000');
    assert.equal(lines[1023].slice(0, 6), '001023');
    for (let i = 0; i < 1024; i++) assert.equal(lines[i].slice(0, 6), String(i).padStart(6, '0'));
  } finally {
    useSpawnThread(false);
  }
});

for (const mode of MODES) test(`w11864: spawnOffThread kills the full process tree on kill() and leaves no orphan on carrier crash (${mode})`, async () => {
  useSpawnThread(mode, () => {});
  try {
    const grandPidFile = path.join(os.tmpdir(), `w11864-grand-${process.pid}-${mode}.txt`);
    fs.rmSync(grandPidFile, { force: true });
    const child = spawnOffThread(node, [
      '-e',
      `const { spawn } = require('node:child_process');
       const fs = require('node:fs');
       const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true, env: { ...process.env, NODE_V8_COVERAGE: '' } });
       fs.writeFileSync(${JSON.stringify(grandPidFile + '.tmp')}, String(g.pid));
       fs.renameSync(${JSON.stringify(grandPidFile + '.tmp')}, ${JSON.stringify(grandPidFile)});
       setTimeout(() => {}, 30000);`,
    ], { env: noCovEnv() });
    for (let i = 0; i < 100 && !fs.existsSync(grandPidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const grandPid = Number(fs.readFileSync(grandPidFile, 'utf8'));
    fs.rmSync(grandPidFile, { force: true });
    assert.ok(grandPid > 0 && alive(grandPid), 'grandchild is running');
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGTERM');
    await exited;
    if (process.platform === 'win32') {
      for (let i = 0; i < 60 && alive(grandPid); i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(alive(grandPid), false, 'grandchild ended with parent process tree on Windows');
    } else {
      try {
        process.kill(grandPid, 'SIGKILL');
      } catch {
        // already gone
      }
    }

    // Carrier crash kills live streaming child
    const crashPidFile = path.join(os.tmpdir(), `w11864-crash-${process.pid}-${mode}.txt`);
    fs.rmSync(crashPidFile, { force: true });
    const c2 = spawnOffThread(node, [
      '-e',
      `const fs = require('node:fs');
       fs.writeFileSync(${JSON.stringify(crashPidFile + '.tmp')}, String(process.pid));
       fs.renameSync(${JSON.stringify(crashPidFile + '.tmp')}, ${JSON.stringify(crashPidFile)});
       setTimeout(() => {}, 30000);`,
    ], { env: noCovEnv() });
    c2.on('error', () => {});
    for (let i = 0; i < 100 && !fs.existsSync(crashPidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const c2Pid = Number(fs.readFileSync(crashPidFile, 'utf8'));
    fs.rmSync(crashPidFile, { force: true });
    assert.ok(c2Pid > 0 && alive(c2Pid), 'second child is running');
    const c2Exited = new Promise<void>((r) => c2.once('exit', () => r()));
    await endSpawnThreadForTest();
    await c2Exited;
    for (let i = 0; i < 60 && alive(c2Pid); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(c2Pid), false, 'child ended when carrier died');
  } finally {
    useSpawnThread(false);
  }
});

for (const mode of MODES) test(`w11864: spawnOffThread reports ENOENT errors and honours a pre-aborted AbortSignal (${mode})`, async () => {
  useSpawnThread(mode, () => {});
  try {
    const missing = spawnOffThread('no-such-agent-binary-w11864', []);
    const err = await new Promise<NodeJS.ErrnoException>((r) => missing.once('error', r));
    assert.equal(err.code, 'ENOENT');

    const ac = new AbortController();
    ac.abort();
    const aborted = spawnOffThread(node, ['-e', 'setTimeout(() => {}, 10000)'], { signal: ac.signal });
    const abortErr = await new Promise<NodeJS.ErrnoException>((r) => aborted.once('error', r));
    assert.equal(abortErr.code, 'ABORT_ERR');
  } finally {
    useSpawnThread(false);
  }
});

for (const mode of MODES) test(`w11864: portal exit leaves zero orphan streaming processes (${mode})`, async () => {
  const pidFile = path.join(os.tmpdir(), `w11864-exit-orphan-${process.pid}-${mode}.txt`);
  const scriptFile = path.join(os.tmpdir(), `w11864-portal-exit-${process.pid}-${mode}.mjs`);
  fs.rmSync(pidFile, { force: true });
  const childCode = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pidFile + '.tmp')}, String(process.pid)); fs.renameSync(${JSON.stringify(pidFile + '.tmp')}, ${JSON.stringify(pidFile)}); process.stdout.write('ready\\n'); setTimeout(() => {}, 30000);`;
  const modUrl = new URL('./spawnThread.ts', import.meta.url).href;
  fs.writeFileSync(
    scriptFile,
    `import { spawnOffThread, useSpawnThread } from ${JSON.stringify(modUrl)};\n` +
      `useSpawnThread(${JSON.stringify(mode)}, (l) => console.error(l));\n` +
      `const c = spawnOffThread(process.execPath, ['-e', ${JSON.stringify(childCode)}]);\n` +
      `c.stdout.once('data', () => process.exit(0));\n`,
  );
  try {
    const p = childProcess.spawn(node, [scriptFile], {
      cwd: path.join(import.meta.dirname, '..'),
      env: noCovEnv(),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let errLog = '';
    p.stderr!.on('data', (d: Buffer) => (errLog += d.toString('utf8')));
    await new Promise<void>((r) => p.once('exit', () => r()));
    for (let i = 0; i < 40 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(pidFile), `child wrote its pid before portal exited (stderr: ${errLog})`);
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
    fs.rmSync(pidFile, { force: true });
    for (let i = 0; i < 60 && alive(childPid); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(childPid), false, 'streaming child ended when portal exited');
  } finally {
    fs.rmSync(scriptFile, { force: true });
    fs.rmSync(pidFile, { force: true });
  }
});
