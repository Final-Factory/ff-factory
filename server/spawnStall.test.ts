// w11864: a project's portal (a cell) keeps answering /api/health, pages, and chat while an agent's process creation
// (CreateProcess on Windows, fork on Linux) stalls. On BEAST on 2026-12-25..26, two agent process starts froze project
// portals for 183.0 s and 198.6 s because Node's child_process.spawn ran on the main thread. Here a real cell
// (server/index.ts) runs with child_process.spawn artificially held for the agent binary while a flag file exists,
// on whichever thread calls it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { signHeaders } from './cellIdentity.ts';
import { VAULT_FILE, Vault } from './vault.ts';

/** Minimal ACP responder over stdio: answers initialize, session/new, session/set_model, and echoes prompts. */
const FAKE_ACP_ECHO = `
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (s) => {
  buf += s;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.method === 'initialize') {
      send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    } else if (m.method === 'session/new') {
      const configOptions = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }];
      send({ id: m.id, result: { sessionId: 'acp-slow-1', configOptions } });
    } else if (m.method === 'session/set_model' || m.method === 'session/set_config_option') {
      send({ id: m.id, result: {} });
    } else if (m.method === 'session/prompt') {
      const text = (m.params?.prompt ?? []).map((b) => b.text ?? '').join('');
      send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'echo: ' + text } } } });
      send({ id: m.id, result: { stopReason: 'end_turn' } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const BUNDLE = JSON.stringify({
  v: 1,
  files: {
    '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{"t":"x"}').toString('base64'),
    '.config/antigravity/credential-user-scope': Buffer.from('user').toString('base64'),
  },
});

/**
 * Loaded into the portal before its own code, and into each of its worker threads. Intercepts child_process.spawn
 * (both ESM and CJS) and blocks via Atomics.wait while the flag file exists whenever the target command matches
 * FF_TEST_SLOW_MATCH. Tells on stderr which thread was held.
 */
const STALL_SPAWN_CJS = `
const childProcess = require('node:child_process');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const { isMainThread } = require('node:worker_threads');

const flag = process.env.FF_TEST_SPAWN_STALL_FLAG;
const match = process.env.FF_TEST_SLOW_MATCH;
const fakeAcp = process.env.FF_TEST_FAKE_ACP;
const cell = new Int32Array(new SharedArrayBuffer(4));
const held = () => !!flag && fs.existsSync(flag);

const realSpawn = childProcess.spawn;

function wrappedSpawn(cmd, args, opts) {
  if (match && typeof cmd === 'string' && cmd.includes(match)) {
    if (held()) {
      fs.writeSync(2, 'held ' + (isMainThread ? 'main' : 'thread') + ' spawn ' + cmd + '\\n');
      while (held()) Atomics.wait(cell, 0, 0, 25);
    }
    if (fakeAcp) return realSpawn.call(this, process.execPath, [fakeAcp, ...(Array.isArray(args) ? args : [])], opts);
  }
  return realSpawn.call(this, cmd, args, opts);
}

childProcess.spawn = wrappedSpawn;
syncBuiltinESMExports();
`;

const ANSWERED_MS = 15_000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 30_000) {
  for (const end = Date.now() + ms; !ok(); await wait(25)) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
}

const cells = new Set<() => Promise<unknown>>();

function makeFakeAgyLauncher(dir: string, fakeAcp: string): string {
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'fake-agy.cmd');
    fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${fakeAcp}" %*\r\n`);
    return cmd;
  }
  const sh = path.join(dir, 'fake-agy.sh');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${fakeAcp}" "$@"\n`, { mode: 0o755 });
  return sh;
}

async function startCell(baseDir: string, env: Record<string, string> = {}) {
  const data = path.join(baseDir, 'data');
  const repo = path.join(baseDir, 'repo');
  const home = path.join(baseDir, 'home');
  const flag = path.join(baseDir, 'spawn-stall');
  const secret = path.join(baseDir, 'cell-secret');
  const keyFile = path.join(baseDir, 'vault.key');
  for (const d of [data, repo, home]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(secret, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
  const key = fs.readFileSync(secret, 'utf8');

  // Seed a vault with a fake Antigravity sign-in for Scott's orchestrator.
  const vault = new Vault({ file: path.join(data, VAULT_FILE), key: () => ({ file: keyFile }) });
  vault.add({ name: 'test-agy', kind: 'antigravity', value: BUNDLE, share: 'anyone' });

  const fakeAcp = path.join(baseDir, 'fake-acp.mjs');
  fs.writeFileSync(fakeAcp, FAKE_ACP_ECHO);
  const fakeAgy = makeFakeAgyLauncher(baseDir, fakeAcp);
  const preload = path.join(baseDir, 'stallSpawn.cjs');
  fs.writeFileSync(preload, STALL_SPAWN_CJS);
  fs.writeFileSync(
    path.join(baseDir, 'config.json'),
    JSON.stringify({
      port: 0,
      host: '127.0.0.1',
      trustProxy: false,
      dataDir: data,
      sandboxRoot: path.join(baseDir, 'sandboxes'),
      repo: { url: repo, basePath: repo },
      unity: { editorPath: path.join(baseDir, 'no-unity', 'Unity.exe'), watchdog: { stallMinutes: 0, runningPollSeconds: 0, autoDismiss: false } },
      voice: { enabled: false, autoInstall: false, tts: false },
      hostGuard: { pollSeconds: 0 },
      vault: { keyFile },
      agentProvider: 'agy',
      agyCap: { weeklyPercent: 100 },
      orchestrator: { notifyOnWorkerEvents: false, agySignIn: 'test-agy' },
      cellMode: { project: 'gizmo', hubPeer: 'loopback', secretFile: secret },
    }),
  );

  const e: NodeJS.ProcessEnv = {
    ...process.env,
    FFSB_DRY_RUN: '1',
    FFSB_CONFIG: path.join(baseDir, 'config.json'),
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    FFSB_SECRETS_DIR: path.join(baseDir, 'secrets'),
    FF_AGY_PATH: fakeAgy,
    FF_TEST_SPAWN_STALL_FLAG: flag,
    FF_TEST_SLOW_MATCH: 'fake-agy',
    FF_TEST_FAKE_ACP: fakeAcp,
    ...env,
  };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete e[k];

  const child = spawn(process.execPath, ['-r', preload, path.join(import.meta.dirname, 'index.ts')], {
    cwd: path.join(import.meta.dirname, '..'),
    env: e,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
  }, 90_000).catch((err: Error) => assert.fail(`${err.message}; it said:\n${log.slice(-3000)}`));

  const at = `http://127.0.0.1:${/on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)![1]}`;
  const heldBy = (who: 'main' | 'thread') => log.split('\n').filter((l) => l.startsWith(`held ${who} `));
  const unanswered = (what: string, ms: number) => (err: Error) =>
    assert.fail(`${what} was not answered in ${ms} ms (${err.message}); held main: ${heldBy('main').join('\n') || 'none'}`);
  const ask = (method: string, p: string, user: string, body?: unknown, ms = 60_000) =>
    fetch(at + p, {
      method,
      signal: AbortSignal.timeout(ms),
      headers: { ...signHeaders(key, 'gizmo', user, 'tailnet', method, p), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(unanswered(`${method} ${p}`, ms));

  return {
    child,
    exited,
    ask,
    log: () => log,
    held: heldBy,
    health: (ms: number) => fetch(`${at}/api/health`, { signal: AbortSignal.timeout(ms) }).catch(unanswered('the health check', ms)),
    stall: () => fs.writeFileSync(flag, '1'),
    release: () => fs.rmSync(flag, { force: true }),
  };
}

function base(t: TestContext) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-spawn-stall-')));
  t.after(async () => {
    for (const stop of cells) await stop();
    cells.clear();
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return d;
}

test('w11864: while an agent process start stalls, the portal keeps answering /api/health and serving a page, and the agent works normally afterward', { timeout: 240_000 }, async (t) => {
  const cell = await startCell(base(t), { FF_SPAWN_THREAD: 'thread' });
  assert.equal((await cell.ask('PUT', '/internal/people', 'hub', { people: [{ userId: 'scott', displayName: 'Scott', role: 'member' }] })).status, 200);
  const orchRes = await cell.ask('POST', '/api/for-me/orchestrator', 'scott', {});
  assert.equal(orchRes.status, 200);
  const { id } = (await orchRes.json()) as { id: string };
  assert.ok(id, 'personal orchestrator session id');

  // Warm page cache as a normal user session would.
  for (const p of ['/', '/api/me', '/api/state']) assert.equal((await cell.ask('GET', p, 'scott')).status, 200, p);

  // Arm the slow process-creation stall and send a chat message that launches the agent.
  cell.stall();
  const msgRes = await cell.ask('POST', `/api/sessions/${id}/message`, 'scott', { text: 'hello slow start' }, ANSWERED_MS);
  assert.equal(msgRes.status, 200, 'chat message accepted while agent spawn stalls');

  await until('the agent spawn to be held on the spawn thread', () => cell.held('thread').length > 0, 30_000).catch((e: Error) =>
    assert.fail(`${e.message}; log:\n${cell.log().slice(-3000)}`),
  );

  // While the agent's process creation is blocked on the spawn thread, /api/health and pages must stay responsive.
  for (const end = Date.now() + 2500; Date.now() < end; await wait(200)) {
    assert.equal((await cell.health(ANSWERED_MS)).status, 200, '/api/health during slow spawn');
    assert.equal((await cell.ask('GET', '/', 'scott', undefined, ANSWERED_MS)).status, 200, 'GET / during slow spawn');
    assert.equal((await cell.ask('GET', '/api/state', 'scott', undefined, ANSWERED_MS)).status, 200, 'GET /api/state during slow spawn');
  }
  assert.deepEqual(cell.held('main'), [], 'no agent spawn ran on the main thread');

  // Release the stall and verify the agent finishes starting and answers normally.
  cell.release();
  let reply = '';
  let lastEvents: unknown = null;
  for (const end = Date.now() + 30_000; Date.now() < end; await wait(250)) {
    const res = await cell.ask('GET', `/api/sessions/${id}/events`, 'scott', undefined, ANSWERED_MS);
    if (res.status === 200) {
      const body = (await res.json()) as { events?: { kind: string; text?: string }[] } | { kind: string; text?: string }[];
      const list = Array.isArray(body) ? body : (body.events ?? []);
      lastEvents = list;
      const assistant = list.find((e) => (e.kind === 'text' || e.kind === 'assistant') && e.text);
      if (assistant?.text) {
        reply = assistant.text;
        break;
      }
    }
  }
  assert.ok(reply.includes('hello slow start'), `agent echoed message after slow start (got: ${JSON.stringify(reply)}, events: ${JSON.stringify(lastEvents)}); log:\n${cell.log().slice(-3000)}`);
});

test('w11864: the same slow agent start with FF_SPAWN_THREAD=off freezes /api/health (proving the test catches main-thread stalls)', { timeout: 240_000 }, async (t) => {
  const cell = await startCell(base(t), { FF_SPAWN_THREAD: 'off' });
  assert.equal((await cell.ask('PUT', '/internal/people', 'hub', { people: [{ userId: 'scott', displayName: 'Scott', role: 'member' }] })).status, 200);
  const orchRes = await cell.ask('POST', '/api/for-me/orchestrator', 'scott', {});
  assert.equal(orchRes.status, 200);
  const { id } = (await orchRes.json()) as { id: string };

  cell.stall();
  void cell.ask('POST', `/api/sessions/${id}/message`, 'scott', { text: 'hello main stall' }).catch(() => {});
  await until('the agent spawn to hold the main thread', () => cell.held('main').length > 0, 30_000).catch((e: Error) =>
    assert.fail(`${e.message}; log:\n${cell.log().slice(-3000)}`),
  );
  await assert.rejects(cell.health(1500), 'health check times out while main thread is blocked in spawn');
  cell.release();
  assert.equal((await cell.health(20_000)).status, 200, 'health check recovers after stall ends');
});
