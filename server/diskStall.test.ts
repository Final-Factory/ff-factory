// w11167: a project's portal (a cell) keeps answering while its disk hangs. On BEAST on 2026-12-24 one close() under
// CellAccountBroker.apply took 90.3 s, and four cells answered nothing for as long. Here a real cell (server/index.ts) runs with
// its file calls below the data folder held for as long as a flag file exists, on whatever thread makes them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ACCOUNT_STATE_FILE } from './accountBroker.ts';
import { signHeaders } from './cellIdentity.ts';

/** Loaded into the portal before its own code, and into each of its threads. Tells on stderr which thread was held, and on what. */
const STALL = `
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread } from 'node:worker_threads';
const { FF_TEST_STALL_FLAG: flag, FF_TEST_STALL_DIR: dir } = process.env;
const { readFileSync, writeSync } = fs;
const web = path.resolve('web', 'dist'); // the page's files, in the app folder on the same disk
const cell = new Int32Array(new SharedArrayBuffer(4));
const heldBy = (p) => {
  try {
    return p.includes(readFileSync(flag, 'utf8'));
  } catch {
    return false;
  }
};
const hold = (call, p) => {
  if (typeof p !== 'string' || !(path.resolve(p).startsWith(dir) || path.resolve(p).startsWith(web)) || !heldBy(p)) return;
  writeSync(2, 'held ' + (isMainThread ? 'main' : 'thread') + ' ' + call + ' ' + path.basename(p) + ' ' + (new Error().stack.split('\\n').slice(3, 12).map((l) => l.trim().replace(/file:.*\\//, '')).join(' < ')) + '\\n');
  while (heldBy(p)) Atomics.wait(cell, 0, 0, 25);
};
const files = new Map();
const { openSync, closeSync } = fs;
fs.openSync = (p, ...a) => { hold('open', p); const fd = openSync(p, ...a); files.set(fd, p); return fd; };
fs.closeSync = (fd) => { const p = files.get(fd); files.delete(fd); hold('close', p); return closeSync(fd); };
for (const call of ['renameSync', 'appendFileSync', 'writeFileSync', 'readFileSync', 'realpathSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'mkdirSync', 'linkSync', 'rmSync']) {
  const real = fs[call];
  fs[call] = Object.assign((p, ...a) => { hold(call, p); return real(p, ...a); }, real);
}
const native = fs.realpathSync.native;
fs.realpathSync.native = (p, ...a) => { hold('realpathSync.native', p); return native(p, ...a); };
`;

/** The stall lasts until the test ends it, so an answer within this, on however busy a computer, came during the stall. */
const ANSWERED_MS = 20_000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 15_000) {
  for (const end = Date.now() + ms; !ok(); await wait(25)) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
}

function writeStall(flag: string, only = '') {
  const tmp = `${flag}.tmp`;
  fs.writeFileSync(tmp, only);
  try {
    fs.renameSync(tmp, flag);
  } catch {
    fs.writeFileSync(flag, only);
    fs.rmSync(tmp, { force: true });
  }
}

/** Each test's cells, stopped before its folder goes. */
const cells = new Set<() => Promise<unknown>>();

async function startCell(base: string, env: Record<string, string> = {}) {
  const data = path.join(base, 'data');
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home');
  const flag = path.join(base, 'stall');
  const secret = path.join(base, 'cell-secret');
  for (const d of [repo, home]) fs.mkdirSync(d, { recursive: true });
  if (!fs.existsSync(secret)) fs.writeFileSync(secret, crypto.randomBytes(32).toString('hex'));
  const key = fs.readFileSync(secret, 'utf8');
  fs.writeFileSync(path.join(base, 'stall.mjs'), STALL);
  fs.writeFileSync(
    path.join(base, 'config.json'),
    JSON.stringify({
      port: 0,
      host: '127.0.0.1',
      trustProxy: false,
      dataDir: data,
      sandboxRoot: path.join(base, 'sandboxes'),
      repo: { url: repo, basePath: repo },
      unity: { editorPath: path.join(base, 'no-unity', 'Unity.exe'), watchdog: { stallMinutes: 0, runningPollSeconds: 0, autoDismiss: false } },
      voice: { enabled: false, autoInstall: false, tts: false },
      hostGuard: { pollSeconds: 0 },
      orchestrator: { notifyOnWorkerEvents: false },
      cellMode: { project: 'gizmo', hubPeer: 'loopback', secretFile: secret },
    }),
  );
  const e: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: path.join(base, 'config.json'), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), FFSB_SECRETS_DIR: path.join(base, 'secrets'), FF_TEST_STALL_FLAG: flag, FF_TEST_STALL_DIR: data, ...env };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete e[k];
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(base, 'stall.mjs')).href, path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env: e, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  cells.add(() => {
    fs.rmSync(flag, { force: true });
    if (child.exitCode === null) child.kill('SIGKILL');
    return exited;
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  await until('the cell to start', () => {
    if (child.exitCode !== null) assert.fail(`the cell exited (${child.exitCode}):\n${log}`);
    return /on http:\/\/127\.0\.0\.1:\d+ /.test(log);
  }, 90_000).catch((e: Error) => assert.fail(`${e.message}; it said:\n${log.slice(-3000)}`));
  const at = `http://127.0.0.1:${/on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)![1]}`;
  const heldBy = (who: 'main' | 'thread') => log.split('\n').filter((l) => l.startsWith(`held ${who} `));
  const unanswered = (what: string, ms: number) => (e: Error) => assert.fail(`${what} was not answered in ${ms} ms (${e.message}); on the event loop: ${heldBy('main').join('\n') || 'no file call'}`);
  const ask = (method: string, p: string, user: string, body?: unknown, ms = 60_000) =>
    fetch(at + p, { method, signal: AbortSignal.timeout(ms), headers: { ...signHeaders(key, 'gizmo', user, 'tailnet', method, p), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }).catch(unanswered(`${method} ${p}`, ms));
  const file = path.join(data, ACCOUNT_STATE_FILE);
  return {
    data,
    file,
    child,
    exited,
    ask,
    log: () => log,
    held: heldBy,
    health: (ms: number) => fetch(`${at}/api/health`, { signal: AbortSignal.timeout(ms) }).catch(unanswered('the health check', ms)),
    /** The hub's push that hung: the account state the cell keeps in memory and saves. */
    push: (asOf: number, ms?: number) => ask('PUT', '/internal/account-state', 'hub', { version: 1, asOf, leaseExpiresAt: asOf + 1, claude: [], agy: [] }, ms),
    saved: () => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { asOf: number }).asOf : undefined),
    /** Hold the file calls below the data folder, or only those whose path has this in it. */
    stall: (only = '') => writeStall(flag, only),
    release: () => fs.rmSync(flag, { force: true }),
  };
}

function base(t: TestContext) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-stall-')));
  t.after(async () => {
    for (const stop of cells) await stop();
    cells.clear();
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return d;
}

test('w11167: while a state write hangs, a cell answers its health check, its page and its people; the write then lands, and a stop waits for it', { timeout: 240_000 }, async (t) => {
  const cell = await startCell(base(t));
  assert.equal((await cell.ask('PUT', '/internal/people', 'hub', { people: [{ userId: 'scott', displayName: 'Scott', role: 'member' }] })).status, 200);
  assert.equal((await cell.push(1)).status, 200);
  await until('the first save', () => cell.saved() === 1);
  // each page's files once before, as a person who has the page open has
  const pages = ['/', '/api/me', '/api/state'];
  for (const p of pages) assert.equal((await cell.ask('GET', p, 'scott')).status, 200, p);

  cell.stall();
  for (const asOf of [2, 3, 4]) assert.equal((await cell.push(asOf, ANSWERED_MS)).status, 200, 'the push is answered');
  await until('a save to hang', () => cell.held('thread').some((l) => l.includes('fileWriteOps'))).catch((e: Error) =>
    assert.fail(`${e.message}; it said:\n${cell.log().slice(-3000)}`),
  );
  // longer than the timers that look each second for request files
  for (const end = Date.now() + Number(process.env.FF_STALL_MS ?? 4000); Date.now() < end; await wait(200)) {
    assert.equal((await cell.health(ANSWERED_MS)).status, 200);
    for (const p of pages) assert.equal((await cell.ask('GET', p, 'scott', undefined, ANSWERED_MS)).status, 200, p);
  }
  assert.equal(cell.saved(), 1, 'the last whole version is what the disk holds');
  assert.deepEqual(cell.held('main'), [], 'no file call held the event loop');

  cell.release();
  await until('the newest to land', () => cell.saved() === 4);
  const before = (JSON.parse(fs.readFileSync(`${cell.file}.1`, 'utf8')) as { asOf: number }).asOf;
  assert.ok(before < 4, `the version before it is an older one (${before})`);

  const saves = () => cell.held('thread').filter((l) => l.includes(ACCOUNT_STATE_FILE)).length;
  const held = saves();
  cell.stall(ACCOUNT_STATE_FILE);
  assert.equal((await cell.push(5, ANSWERED_MS)).status, 200);
  await until('that save to hang', () => saves() > held);
  // as scripts/restart.ps1 stops it, while the save hangs: it goes only once the save has landed
  fs.writeFileSync(path.join(cell.data, 'restart.request'), '');
  await until('the stop to begin', () => cell.log().includes('stopping (restart)'), 60_000).catch((e: Error) =>
    assert.fail(`${e.message}; it said:\n${cell.log().slice(-3000)}`),
  );
  await wait(3000);
  assert.equal(cell.child.exitCode, null, 'it waits for the save');
  cell.release();
  assert.equal(await cell.exited, 0, cell.log().slice(-3000));
  assert.equal(cell.saved(), 5, 'a stop leaves nothing unsaved');
});

test('w11167: a cell killed while a state write hangs leaves the last whole version, and starts from it', { timeout: 240_000 }, async (t) => {
  const b = base(t);
  const cell = await startCell(b);
  assert.equal((await cell.push(1)).status, 200);
  await until('the first save', () => cell.saved() === 1);
  cell.stall();
  assert.equal((await cell.push(2, ANSWERED_MS)).status, 200);
  await until('a save to hang', () => cell.held('thread').some((l) => l.includes('fileWriteOps'))).catch((e: Error) =>
    assert.fail(`${e.message}; it said:\n${cell.log().slice(-3000)}`),
  );
  cell.child.kill('SIGKILL');
  await cell.exited;
  assert.equal(cell.saved(), 1);
  cell.release();
  const again = await startCell(b);
  assert.equal((await again.health(10_000)).status, 200);
  assert.ok(!again.log().includes('DATA RECOVERY'), 'nothing was damaged');
  assert.equal((await again.push(3)).status, 200);
  await until('its own save', () => again.saved() === 3);
});

test('w11167: the same stall with FF_WRITE_THREAD=off holds the cell, as it was (so the test above tests something)', { timeout: 240_000 }, async (t) => {
  const cell = await startCell(base(t), { FF_WRITE_THREAD: 'off' });
  assert.equal((await cell.health(10_000)).status, 200);
  cell.stall();
  void cell.push(1).catch(() => {});
  await until('the event loop to be held', () => cell.held('main').length > 0);
  await assert.rejects(cell.health(1500));
  cell.release();
  assert.equal((await cell.health(20_000)).status, 200);
});

test('w11324: narrowing the stall filter unblocks a thread held by an earlier wider stall', { timeout: 30_000 }, async (t) => {
  const b = base(t);
  const data = path.join(b, 'data');
  const flag = path.join(b, 'stall');
  const probe = path.join(b, 'probe.mjs');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(b, 'stall.mjs'), STALL);
  fs.writeFileSync(
    probe,
    `
import fs from 'node:fs';
import path from 'node:path';
try { fs.statSync(path.join(process.env.FF_TEST_STALL_DIR, 'restart.request')); } catch {}
console.log('unblocked');
`,
  );
  writeStall(flag, '');
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(b, 'stall.mjs')).href, probe], {
    env: { ...process.env, FF_TEST_STALL_FLAG: flag, FF_TEST_STALL_DIR: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  cells.add(() => {
    fs.rmSync(flag, { force: true });
    if (child.exitCode === null) child.kill('SIGKILL');
    return exited;
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  await until('the probe to be held on restart.request', () => err.includes('held main statSync restart.request'));
  // Same release-then-stall sequence as the cell test, without waiting for the held thread's 25 ms poll to observe the gap.
  fs.rmSync(flag, { force: true });
  writeStall(flag, ACCOUNT_STATE_FILE);
  await until('the probe to unblock once the filter narrows', () => out.includes('unblocked'), 5_000);
  assert.equal(await exited, 0);
});
