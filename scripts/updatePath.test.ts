import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { checkoutFromBundle, checkPublished } from '../machine/selfUpdate.ts';
import { execFileSync } from 'node:child_process';
import { AGENTS_REPO_URL, BRANCH, legacyToolsCheckout, MARKETPLACE, marketplaceVersions, publishAgentTools, toolsCheckout } from '../server/agentTools.ts';
import { toolsResult } from '../server/machineRollout.ts';
import { gitExecFileSync } from '../server/safeGit.ts';
import { exec } from './worker/worker.ts';

/**
 * w5573 (lothsahn, before #1179 merged: "If we get that wrong we may be unable to update workers and have to manually
 * reinstall"): the update path, through the git fence (server/safeGit.ts), against real GitHub, on each OS CI runs (Linux
 * in ci.yml, Windows in windows.yml, .github/windows-tests.txt). Each leg is the real code a machine updates with:
 * - the installer's anonymous clone and fetch of ff-factory (scripts/worker/worker.ts exec, fenced);
 * - the daemon's self-update (machine/selfUpdate.ts, w5516): the portal's bundle (`bundle create <f> HEAD`,
 *   server/machineLink.ts) fetched into an install's src and checked out at the commit, which must be on the published
 *   main (a real fetch of github.com/Final-Factory/ff-factory), and a commit that is not refused;
 * - `worker.ts tools` (server/agentTools.ts): FF Factory's tools checkout cloned, then fetched and fast-forwarded, and
 *   registerAgents.sh started from a fresh clone of final-factory-agents (the script itself is replaced by a stand-in
 *   that records where it ran and installs master's versions: CI has no Claude Code).
 * It reaches github.com, so it runs on CI or with FF_NETWORK_TESTS=1, and is skipped elsewhere.
 */
const online = !!(process.env.CI || process.env.FF_NETWORK_TESTS);
const FF = 'https://github.com/Final-Factory/ff-factory.git';
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'w5573-update-'));
const plain = (cwd: string, ...a: string[]) => String(gitExecFileSync(['-C', cwd, ...a], { encoding: 'utf8', windowsHide: true })).trim();
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
const anon = ['-c', 'credential.helper=', '-c', 'credential.interactive=never'];
/**
 * w11376: abort a stalled GitHub transfer after 30 s instead of hanging until the 5-minute command timeout. The floor is
 * 400 KB/s: the clone is 84 MB (2026-12-28), so one slower than some 280 KB/s cannot end in 5 minutes, and that timeout is not
 * retried. Below the floor it is given up and tried again; at it, it ends in 3.5 minutes. At 1 KB/s (run 52144317649, w11720) and
 * at 100 KB/s (run 52207988987, w11567) a clone could be too fast to give up and too slow to end.
 */
const lowSpeed = ['-c', 'http.lowSpeedLimit=400000', '-c', 'http.lowSpeedTime=30'];
/**
 * w11779: the publish's own git (server/agentTools.ts) gives up only under 1 KB/s, right for a machine on a slow line, so its clones
 * here could crawl for minutes and never be tried again (run 52263279623: 184 s, over the file's 150 s limit). They get the floor above.
 */
const atFloor = (args: string[]) => args.map((a) => (a.startsWith('http.lowSpeedLimit=') ? lowSpeed[1] : a));
const cleanDir = (dir: string) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });

/** Target directory of a `git [...opts] clone [...flags] <url> <dir>` invocation, or undefined for other git commands. */
function cloneTarget(args: string[]): string | undefined {
  let sub = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-c' || a === '-C') {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    sub = i;
    break;
  }
  if (sub < 0 || args[sub] !== 'clone') return undefined;
  const target = args.at(-1);
  return target && !target.startsWith('-') && !/^https?:\/\//i.test(target) ? target : undefined;
}

/**
 * w6141: the hosted runner sometimes cannot reach github.com at all (run 45864772073, macos-latest: "Failed to connect to
 * github.com port 443 after 10679 ms: Couldn't connect to server" on the first clone). These tests check the update path,
 * not the runner's network, so a leg that reaches GitHub is run again after a pause (how often: pausesFor), when and only when
 * git says it never connected or GitHub stalled/dropped the transfer. Every other failure (a refusal, a missing ref, a
 * fence error, or a full command timeout) stays fatal on its first try.
 */
/**
 * w8416: GitHub also refuses anonymous git for a moment now and then: on run 47572124893 (macos-latest, 2026-12-05 21:37Z)
 * three clones of public repos in the same second got "fatal: unable to get password from user / fatal: expected flush after
 * ref listing", an auth prompt for a repo that needs none. That answer is retried too; a plain 403 or "not found" stays fatal.
 */
/**
 * w11376: GitHub also stalls or drops a transfer mid-packfile (PR #2712 run 51747242410, Windows tests (1/4):
 * `git clone` hung 300 s with `fatal: early EOF`). With `lowSpeed`, curl aborts a stalled transfer after 30 s with
 * `Operation too slow`; low-speed aborts, `early EOF`, and mid-transfer RPC/sideband disconnects are retried (cleaning up
 * any partial clone directory first), while a hard command timeout (`(stopped after N s)`) stays fatal.
 */
const connectFailure = (text: string) =>
  !/\(stopped after \d+ s\)/i.test(text) &&
  /Failed to connect to|Couldn't connect to server|Could not connect to server|Could not resolve host|expected flush after ref listing|Operation too slow|early EOF|unexpected disconnect while reading sideband packet|RPC failed; curl (?:18|56|92)\b|the remote end hung up unexpectedly/i.test(text);
const RETRY_PAUSES_MS = [5_000, 15_000];
/**
 * w11592: a hosted Mac lost its network for over 80 s (run 51994008795: "Couldn't connect to server" at 19:04:00Z, then
 * "Could not resolve host" until 19:05:21Z; the next test cloned from github.com seconds later), longer than the two pauses
 * above. A leg that never reached GitHub at all waits such an outage out; a stalled, dropped or refused transfer keeps two.
 */
const OUTAGE_PAUSES_MS = [5_000, 15_000, 30_000, 60_000];
const neverConnected = (text: string) => /Failed to connect to|Couldn't connect to server|Could not connect to server|Could not resolve host/i.test(text);
const pausesFor = (text: string) => (neverConnected(text) ? OUTAGE_PAUSES_MS : RETRY_PAUSES_MS);
type Pauses = number[] | ((text: string) => number[]);
const pausesOf = (p: Pauses, text: string) => (typeof p === 'function' ? p(text) : p);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run an exec-style leg ({ code, stderr }) again after a pause while it failed on a transient GitHub network error. */
async function retryExec<R extends { code: number; stderr: string }>(
  run: () => Promise<R>,
  pauses: Pauses = pausesFor,
  onRetry?: () => void,
): Promise<R> {
  for (let i = 0; ; i++) {
    const r = await run();
    const waits = pausesOf(pauses, r.stderr);
    if (r.code === 0 || i >= waits.length || !connectFailure(r.stderr)) return r;
    console.log(`w6141: git could not reach GitHub (${r.stderr.trim()}); trying again in ${waits[i] / 1000} s`);
    await pause(waits[i]);
    onRetry?.();
  }
}

/** Run a leg that throws (a sync or async call) again after a pause while it threw a transient GitHub network error. */
async function retryThrow<T>(run: () => T | Promise<T>, pauses: Pauses = pausesFor, onRetry?: () => void): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await run();
    } catch (e) {
      const err = e as Error & { stderr?: unknown };
      const text = `${err?.message ?? e}\n${err?.stderr ?? ''}`;
      const waits = pausesOf(pauses, text);
      if (i >= waits.length || !connectFailure(text)) throw e;
      console.log(`w6141: git could not reach GitHub (${text.trim()}); trying again in ${waits[i] / 1000} s`);
      await pause(waits[i]);
      onRetry?.();
    }
  }
}

test('w11592: a leg that never reached GitHub waits out an outage of over 80 s; a stalled or refused transfer keeps two retries', async () => {
  const lost = "fatal: unable to access 'https://github.com/x.git/': Could not resolve host: github.com";
  const quick = (text: string) => pausesFor(text).map(() => 0);
  const tries = async (text: string) => {
    let n = 0;
    const r = await retryExec(async () => (n++, { code: 128, stderr: text }), quick);
    assert.equal(r.code, 128, 'a network that never comes back still fails the leg');
    return n;
  };
  assert.equal(await tries(lost), 5);
  assert.equal(await tries('fatal: early EOF'), 3);
  assert.equal(await tries('fatal: expected flush after ref listing'), 3);
  assert.equal(await tries('The requested URL returned error: 403'), 1);
  assert.ok(pausesFor(lost).reduce((a, b) => a + b, 0) > 81_000, 'longer than the outage measured');

  let n = 0;
  const back = await retryThrow(() => { if (++n < 5) throw new Error(lost); return 'ok'; }, quick);
  assert.equal(back, 'ok');
});

test('w6141: only a connect failure is retried, no more often than its pauses; every other failure is fatal on its first try', async () => {
  for (const t of [
    "fatal: unable to access 'https://github.com/Final-Factory/ff-factory.git/': Failed to connect to github.com port 443 after 10679 ms: Couldn't connect to server",
    "fatal: unable to access 'https://github.com/Final-Factory/ff-factory.git/': Could not resolve host: github.com",
    "Couldn't connect to server",
    // Linux's newer curl (measured on biscuit, git clone https://127.0.0.1:9/x.git):
    "fatal: unable to access 'https://127.0.0.1:9/x.git/': Failed to connect to 127.0.0.1 port 9 after 0 ms: Could not connect to server",
    'Could not connect to server',
    // GitHub refusing anonymous git for a moment (w8416, run 47572124893):
    'fatal: unable to get password from user\nfatal: expected flush after ref listing',
    // Mid-transfer GitHub stalls / low-speed abort / early EOF (w11376, PR #2712 run 51747242410):
    "error: RPC failed; curl 28 Operation too slow. Less than 1000 bytes/sec transferred the last 30 seconds\nfatal: expected 'packfile'",
    "fatal: unable to access 'https://github.com/Final-Factory/ff-factory.git/': Operation too slow. Less than 1000 bytes/sec transferred the last 30 seconds",
    'fatal: early EOF',
    'fatal: fetch-pack: unexpected disconnect while reading sideband packet\nfatal: early EOF',
    'error: RPC failed; curl 18 transfer closed with outstanding read data remaining\nfatal: fetch-pack: invalid index-pack output',
    'error: RPC failed; curl 56 Recv failure: Connection reset by peer',
    'error: RPC failed; curl 92 HTTP/2 stream 5 was not closed cleanly: CANCEL (err 8)',
    'fatal: the remote end hung up unexpectedly',
  ]) assert.equal(connectFailure(t), true, t);
  for (const t of [
    "fatal: Remote branch nope not found in upstream origin",
    "fatal: repository 'https://github.com/Final-Factory/nope.git/' not found",
    "fatal: unable to access 'https://github.com/x.git/': The requested URL returned error: 403",
    "fatal: unable to access 'https://github.com/x.git/': Operation timed out after 300000 milliseconds",
    'fatal: early EOF\n(stopped after 300 s)',
    "fatal: unable to access 'https://github.com/x.git/': SSL certificate problem: unable to get local issuer certificate",
    'commit 0123456789ab is not on main at https://github.com/Final-Factory/ff-factory.git: refused, nothing was changed',
    '',
  ]) assert.equal(connectFailure(t), false, t);

  const fast = [0, 0];
  const connect = { code: 128, stderr: "fatal: unable to access 'https://github.com/x.git/': Failed to connect to github.com port 443" };
  const other = { code: 128, stderr: 'fatal: Remote branch nope not found in upstream origin' };
  const ok = { code: 0, stderr: '' };
  const seq = (rs: { code: number; stderr: string }[]) => { let n = 0; return { run: async () => rs[n++], calls: () => n }; };

  let s = seq([connect, ok]);
  assert.equal((await retryExec(s.run, fast)).code, 0, 'a connect failure then a success: retried');
  assert.equal(s.calls(), 2);
  s = seq([connect, connect, connect, ok]);
  assert.equal((await retryExec(s.run, fast)).stderr, connect.stderr, 'three connect failures: given up after the second retry');
  assert.equal(s.calls(), 3);
  s = seq([other, ok]);
  assert.equal((await retryExec(s.run, fast)).stderr, other.stderr, 'another failure: not retried');
  assert.equal(s.calls(), 1);
  s = seq([connect, other, ok]);
  assert.equal((await retryExec(s.run, fast)).stderr, other.stderr, 'a connect failure then another failure: that one is fatal');
  assert.equal(s.calls(), 2);

  let n = 0;
  assert.equal(await retryThrow(() => { if (n++ === 0) throw new Error('could not read main (Command failed: Could not resolve host: github.com)'); return 'ok'; }, fast), 'ok');
  assert.equal(n, 2, 'a thrown connect failure: retried');
  n = 0;
  await assert.rejects(retryThrow(async () => { n++; throw new Error('commit 0123 is not on main: refused'); }, fast), /is not on main/);
  assert.equal(n, 1, 'a thrown refusal: not retried');
  n = 0;
  await assert.rejects(retryThrow(() => { n++; throw Object.assign(new Error('Command failed: git clone'), { stderr: Buffer.from("Couldn't connect to server") }); }, fast), /Command failed/);
  assert.equal(n, 3, "a sync throw whose stderr says it never connected: tried three times, then thrown");
});

test('w11376: low-speed stall / early EOF is retried and cleans up a partial clone directory before retrying', async () => {
  assert.equal(cloneTarget([...anon, ...lowSpeed, 'clone', '--quiet', '--branch', 'main', FF, '/tmp/target']), '/tmp/target');
  assert.equal(cloneTarget(['-C', '/tmp/repo', ...lowSpeed, 'fetch', '--quiet', 'origin', 'main']), undefined);
  assert.equal(cloneTarget(['clone', '--quiet', FF]), undefined);

  const dir = scratch();
  try {
    const fast = [0, 0];
    const target = path.join(dir, 'partial-exec');
    let attempts = 0;
    let sawCleanOnRetry = false;
    const r = await retryExec(
      async () => {
        attempts++;
        if (attempts === 1) {
          fs.mkdirSync(path.join(target, '.git'), { recursive: true });
          fs.writeFileSync(path.join(target, '.git', 'HEAD'), 'partial');
          return { code: 128, stderr: 'error: RPC failed; curl 28 Operation too slow. Less than 1000 bytes/sec transferred the last 30 seconds\nfatal: early EOF' };
        }
        sawCleanOnRetry = !fs.existsSync(target);
        fs.mkdirSync(path.join(target, '.git'), { recursive: true });
        return { code: 0, stderr: '' };
      },
      fast,
      () => cleanDir(target),
    );
    assert.equal(r.code, 0, 'low-speed / early EOF retried and succeeded');
    assert.equal(attempts, 2);
    assert.equal(sawCleanOnRetry, true, 'partial clone directory was removed before retrying');

    // A non-retryable failure (e.g. hard 300 s timeout) does not retry and does not call onRetry.
    let cleanedOnFatal = false;
    let fatalAttempts = 0;
    const fatal = await retryExec(
      async () => {
        fatalAttempts++;
        return { code: -1, stderr: 'fatal: early EOF\n(stopped after 300 s)' };
      },
      fast,
      () => {
        cleanedOnFatal = true;
      },
    );
    assert.equal(fatal.code, -1);
    assert.equal(fatalAttempts, 1, 'hard command timeout is not retried');
    assert.equal(cleanedOnFatal, false, 'onRetry is not called when not retrying');

    // retryThrow also retries early EOF and cleans up a partial clone directory before retrying.
    const throwTarget = path.join(dir, 'partial-throw');
    let throwAttempts = 0;
    let sawCleanOnThrowRetry = false;
    const out = await retryThrow(
      () => {
        throwAttempts++;
        if (throwAttempts === 1) {
          fs.mkdirSync(path.join(throwTarget, '.git'), { recursive: true });
          throw Object.assign(new Error('Command failed: git clone'), { stderr: Buffer.from('fatal: early EOF') });
        }
        sawCleanOnThrowRetry = !fs.existsSync(throwTarget);
        return 'cloned';
      },
      fast,
      () => cleanDir(throwTarget),
    );
    assert.equal(out, 'cloned');
    assert.equal(throwAttempts, 2);
    assert.equal(sawCleanOnThrowRetry, true, 'retryThrow removed partial clone directory before retrying');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11720: a clone too slow to end in its 5 minutes is given up early, with an answer the retry takes', async () => {
  const dir = scratch();
  const timers: NodeJS.Timeout[] = [];
  // 200 KB/s: over the floors that were too low, and 7 minutes for the clone.
  const server = http.createServer((_q, res) => {
    res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
    res.write('001e# service=git-upload-pack\n0000');
    timers.push(setInterval(() => res.write('a'.repeat(20_000)), 100));
  });
  try {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`;
    const r = await exec('git', [...anon, ...lowSpeed, '-c', 'http.lowSpeedTime=2', 'clone', '--quiet', url, path.join(dir, 'x')], { env, timeoutMs: 30_000 });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Operation too slow/);
    assert.ok(connectFailure(r.stderr), r.stderr);
  } finally {
    timers.forEach(clearInterval);
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w5573: the installer clones and fetches ff-factory, and the daemon self-updates to a --ref commit, through the fence', { skip: !online && 'reaches github.com: CI or FF_NETWORK_TESTS=1', timeout: 10 * 60_000 }, async () => {
  const dir = scratch();
  try {
    const clone = path.join(dir, 'ff-factory');
    const c = await retryExec(
      () => exec('git', [...anon, ...lowSpeed, 'clone', '--quiet', '--branch', 'main', FF, clone], { env, timeoutMs: 5 * 60_000 }),
      pausesFor,
      () => cleanDir(clone),
    );
    assert.equal(c.code, 0, `clone: ${c.stderr}`);
    const f = await retryExec(() => exec('git', [...anon, ...lowSpeed, '-C', clone, 'fetch', '--quiet', 'origin', 'main'], { env, timeoutMs: 5 * 60_000 }));
    assert.equal(f.code, 0, `fetch: ${f.stderr}`);
    const commit = plain(clone, 'rev-parse', 'origin/main');

    // The portal's bundle, as server/machineLink.ts makes it: `bundle create <f> HEAD` at the commit.
    plain(clone, '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', commit);
    const bundle = path.join(dir, 'portal.bundle');
    plain(clone, 'bundle', 'create', '--quiet', bundle, 'HEAD');

    const src = path.join(dir, 'app', 'src');
    await checkoutFromBundle(src, bundle, commit);
    assert.equal(plain(src, 'rev-parse', 'HEAD'), commit, 'the install is on the commit');
    await retryThrow(() => checkPublished(src, commit));

    plain(src, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', 'commit', '--quiet', '--allow-empty', '-m', 'not published');
    const unpublished = plain(src, 'rev-parse', 'HEAD');
    await assert.rejects(retryThrow(() => checkPublished(src, unpublished)), /is not on main/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w5573: worker.ts tools clones, then fast-forwards, the tools checkout and runs registerAgents.sh from a fresh clone, through the fence', { skip: !online && 'reaches github.com: CI or FF_NETWORK_TESTS=1', timeout: 10 * 60_000 }, async () => {
  const dir = scratch();
  try {
    const home = path.join(dir, 'home');
    const claudeDir = path.join(home, '.claude');
    const root = path.join(dir, 'root');
    const tmp = path.join(dir, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const runs: { cwd: string; script: boolean }[] = [];
    const d = {
      // Git for real; the script's shell is replaced by a stand-in that installs master's versions where it ran.
      exec: async (cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) => {
        if (cmd === 'git') {
          const target = cloneTarget(args);
          assert.ok(!cloneTarget(args) || atFloor(args).includes(lowSpeed[1]), 'a clone is given up when too slow');
          return retryExec(() => exec(cmd, atFloor(args), o), pausesFor, target ? () => cleanDir(target) : undefined);
        }
        const cwd = o.cwd ?? '';
        runs.push({ cwd, script: fs.existsSync(path.join(cwd, 'registerAgents.sh')) });
        const latest = marketplaceVersions(JSON.parse(fs.readFileSync(path.join(cwd, '.claude-plugin', 'marketplace.json'), 'utf8')));
        const plugins = Object.fromEntries(['ff-agents', 'ff-speckit', ...(args.includes('ff-discord') ? ['ff-discord'] : [])].map((p) => [`${p}@${MARKETPLACE}`, [{ scope: 'user', version: latest[p] }]]));
        fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
        return { code: 0, stdout: '', stderr: '' };
      },
      say: (l: string) => lines.push(l),
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claudeDir },
      home,
      tmpdir: tmp,
      platform: process.platform,
    };
    const lines: string[] = [];
    for (const leg of ['clone', 'fetch']) {
      lines.length = 0;
      // w8416: retried as the other legs are, when and only when GitHub was not reached (connectFailure).
      const { code } = await retryExec(async () => {
        lines.length = 0;
        return { code: await publishAgentTools(root, d), stderr: lines.join('\n') };
      });
      assert.equal(code, 0, `${leg}: ${lines.join('\n')}`);
      assert.ok(fs.existsSync(path.join(toolsCheckout(root), 'registerAgents.sh')), `${leg}: the tools checkout is there`);
    }
    assert.equal(runs.length, 2);
    for (const r of runs) {
      assert.ok(r.script, 'registerAgents.sh was in the folder it ran from');
      assert.ok(path.resolve(r.cwd).startsWith(path.resolve(tmp)), `it ran from a fresh clone, not the tools checkout: ${r.cwd}`);
    }
    assert.deepEqual(fs.readdirSync(tmp), [], 'the fresh clones are removed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("w5597: an old-layout machine publishes from the new checkout; hooks and scripts planted where workers write never run, and the new checkout's own hooks are off", { skip: !online && 'reaches github.com: CI or FF_NETWORK_TESTS=1', timeout: 10 * 60_000 }, async () => {
  const dir = scratch();
  try {
    const home = path.join(dir, 'home');
    const claudeDir = path.join(home, '.claude');
    const root = path.join(dir, 'root');
    const planted = path.join(dir, 'planted');
    const hook = `#!/bin/sh\necho "$0" >> "${planted.split(path.sep).join('/')}"\n`;
    const plant = (gitDir: string) => {
      for (const h of ['post-checkout', 'post-merge', 'reference-transaction', 'pre-auto-gc', 'post-rewrite']) {
        fs.mkdirSync(path.join(gitDir, 'hooks'), { recursive: true });
        fs.writeFileSync(path.join(gitDir, 'hooks', h), hook, { mode: 0o755 });
      }
    };
    // The machine before w5597: FF Factory's checkout in <root>/tools, which a worker can write, and the marker naming it.
    const legacy = legacyToolsCheckout(root);
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    await retryThrow(
      () => gitExecFileSync([...lowSpeed, 'clone', '--quiet', '--depth', '1', '--branch', BRANCH, AGENTS_REPO_URL, legacy], { env, windowsHide: true, stdio: 'pipe' }),
      pausesFor,
      () => cleanDir(legacy),
    );
    plant(path.join(legacy, '.git'));
    fs.writeFileSync(path.join(legacy, 'registerAgents.sh'), hook, { mode: 0o755 });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, `${MARKETPLACE}-checkout`), `${legacy}\n`);
    const runs: string[] = [];
    const lines: string[] = [];
    const d = {
      exec: async (cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) => {
        if (cmd === 'git') {
          const target = cloneTarget(args);
          assert.ok(!cloneTarget(args) || atFloor(args).includes(lowSpeed[1]), 'a clone is given up when too slow');
          return retryExec(() => exec(cmd, atFloor(args), o), pausesFor, target ? () => cleanDir(target) : undefined);
        }
        const cwd = o.cwd ?? '';
        runs.push(cwd);
        const latest = marketplaceVersions(JSON.parse(fs.readFileSync(path.join(cwd, '.claude-plugin', 'marketplace.json'), 'utf8')));
        const plugins = Object.fromEntries(['ff-agents', 'ff-speckit', ...(args.includes('ff-discord') ? ['ff-discord'] : [])].map((p) => [`${p}@${MARKETPLACE}`, [{ scope: 'user', version: latest[p] }]]));
        fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
        return { code: 0, stdout: '', stderr: '' };
      },
      say: (l: string) => lines.push(l),
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claudeDir },
      home,
      // No tmpdir, as the daemon runs it: the run's folder is made beside the new checkout.
      platform: process.platform,
    };
    const co = toolsCheckout(root);
    assert.equal(await publishAgentTools(root, d), 0, lines.join('\n'));
    assert.ok(fs.existsSync(path.join(co, '.git')), 'the new checkout is cloned');
    assert.equal(fs.existsSync(planted), false, `nothing planted in the old checkout ran: ${fs.existsSync(planted) ? fs.readFileSync(planted, 'utf8') : ''}`);
    assert.equal(fs.readFileSync(path.join(legacy, 'registerAgents.sh'), 'utf8'), hook, 'the old checkout is left as it is');
    assert.equal(fs.readFileSync(path.join(claudeDir, `${MARKETPLACE}-checkout`), 'utf8'), `${co}\n`, "publish-skills' marker moved");
    assert.equal(runs.length, 1);
    assert.ok(path.resolve(runs[0]).startsWith(path.resolve(path.dirname(co))), `the script ran from a fresh clone in ${path.dirname(co)}: ${runs[0]}`);
    assert.deepEqual(fs.readdirSync(path.dirname(co)), [MARKETPLACE], 'the run folder is removed');
    const t = toolsResult(0, lines.join('\n'));
    assert.equal(t.status, 'ok');
    assert.ok(t.before && t.after && t.latest && t.latestSha, `the rollout reads it: ${JSON.stringify(t)}`);
    assert.ok(t.checkout?.startsWith(`${co} at `) && /^[0-9a-f]{12}$/.test(t.checkout.slice(co.length + 4)), `checkout line: ${t.checkout}`);

    // The new checkout's own hooks: live for a plain git (the control), off for the publish's.
    const head = plain(co, 'rev-parse', 'HEAD');
    plant(path.join(co, '.git'));
    execFileSync('git', ['-C', co, 'reset', '--quiet', '--hard', 'HEAD~1'], { env, windowsHide: true });
    assert.ok(fs.existsSync(planted), 'control: a plain git runs the planted hook');
    fs.rmSync(planted);
    lines.length = 0;
    assert.equal(await publishAgentTools(root, d), 0, lines.join('\n'));
    // Fast-forwarded to the branch's tip: the clone's head or a later one, since the live repo may take a push while
    // this test runs (w5749: CI run 45659709342 failed when final-factory-agents moved on between the two clones).
    const now = plain(co, 'rev-parse', 'HEAD');
    assert.ok(now === head || plain(co, 'merge-base', head, now) === head, `fast-forwarded: ${lines.join('\n')}`);
    assert.equal(fs.existsSync(planted), false, `no hook ran in the publish's fetch and merge: ${fs.existsSync(planted) ? fs.readFileSync(planted, 'utf8') : ''}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
