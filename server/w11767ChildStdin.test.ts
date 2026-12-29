import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { agyQuery } from './agyQuery.ts';
import { AgyAccounts, AgySignIn } from './agyAccounts.ts';
import { fencedPs } from './testProcs.ts';
import { tmpDir } from './testTmp.ts';

fencedPs({ after });

/**
 * w11767: a write to an agy process that has just ended is no uncaught exception (node:test fails a test on one), and one
 * to an agy that still runs is reported, never dropped.
 */

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'fakeAcpAgent.mjs');
const BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{"t":"x"}').toString('base64') } });

/** Kills the child and waits for its end without the event loop turning: Node still holds its stdin as writable afterwards. */
function endUnseen(p: ChildProcess) {
  const pid = p.pid!;
  process.kill(pid, 'SIGKILL');
  const gone = () => {
    if (process.platform !== 'win32') return /^Z|^$/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  const until = Date.now() + 30_000;
  while (!gone()) assert.ok(Date.now() < until, 'the child did not end');
  assert.equal(p.exitCode ?? p.signalCode, null, 'Node has not seen the end yet');
  assert.equal(p.stdin!.writable, true);
}

/** The next turns of the event loop, for a late 'error' event to arrive in this test. */
const settle = () => new Promise((r) => setTimeout(r, 300));

function agyRun(start: (args: string[], o: { cwd: string; env: Record<string, string> }) => ChildProcess, opts: Partial<Options> = {}) {
  const dir = tmpDir('w11767-');
  async function* prompt() {
    yield { type: 'user', message: { role: 'user', content: 'tool' }, parent_tool_use_id: null, session_id: '', uuid: 'u1' } as unknown as SDKUserMessage;
    await new Promise(() => {});
  }
  return agyQuery({ tmpDir: dir, stdinGraceMs: 200, spawn: (_c, args, o) => start(args, o) })({
    prompt: prompt(),
    options: { cwd: dir, env: { FF_AGY_BUNDLE: BUNDLE, PATH: process.env.PATH ?? '' }, ...opts } as Options,
  });
}

test('w11767: agy that ends before the reply to its request is written ends the run with its exit, not an uncaught EPIPE', { timeout: 30_000 }, async () => {
  let child: ChildProcess | undefined;
  let asked = false;
  const q = agyRun((args, o) => (child = spawn(process.execPath, [FAKE, ...args], { ...o, stdio: 'pipe' })), {
    canUseTool: async (_n, input) => {
      asked = true;
      endUnseen(child!);
      return { behavior: 'allow', updatedInput: input };
    },
  });
  const seen: SDKMessage[] = [];
  await assert.rejects(async () => {
    for await (const m of q) seen.push(m);
  }, /agy exited with code/);
  await settle();
  assert.ok(asked && seen.length > 0);
});

test('w11767: agy that runs on but closed its stdin fails the run and says why', { timeout: 30_000 }, async (t) => {
  let child: ChildProcess | undefined;
  // process.stdin.destroy() leaves the descriptor open: read and close fd 0 itself. On Windows, node.exe keeps the pipe
  // handle open after fs.closeSync(0), so use python there to close OS fd 0 while staying alive.
  const deafNode = `const fs = require('fs'); const b = Buffer.alloc(65536); let n = 0;
    while (!n) try { n = fs.readSync(0, b); } catch (e) { if (e.code !== 'EAGAIN') throw e; }
    const { id } = JSON.parse(b.toString('utf8', 0, n)); fs.closeSync(0);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n'); setInterval(() => {}, 1000);`;
  const deafPy = `import json, os, sys, time
m = json.loads(sys.stdin.readline())
os.close(0)
sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {}}) + "\\n")
sys.stdout.flush()
time.sleep(60)`;
  const q = agyRun((_args, o) =>
    (child = process.platform === 'win32'
      ? spawn('python', ['-c', deafPy], { ...o, stdio: 'pipe' })
      : spawn(process.execPath, ['-e', deafNode], { ...o, stdio: 'pipe' })));
  t.after(() => child?.kill('SIGKILL'));
  await assert.rejects(async () => {
    for await (const _ of q);
  }, /agy still runs but takes no more input: .*(EPIPE|EOF|ECONNRESET)/);
});

/** A sign-in (on pipes, as on Windows) whose agy prints the link and then runs `after`. */
async function signIn(t: { after(fn: () => void): void }, after: string, closeStdinWin = false) {
  const dir = tmpDir('w11767-');
  let child: ChildProcess | undefined;
  const link = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s_1';
  const say = `process.stdout.write('Open this link:\\n\\n  ${link}\\n\\nThen paste the authorization code and press Enter:\\n')`;
  const py = `import os, sys, time
os.close(0)
sys.stdout.write('Open this link:\\n\\n  ${link}\\n\\nThen paste the authorization code and press Enter:\\n')
sys.stdout.flush()
time.sleep(60)`;
  const deps = {
    dataDir: path.join(dir, 'data'),
    vault: () => undefined,
    agyPath: 'agy.exe',
    platform: 'win32' as const,
    stdinGraceMs: 200,
    spawn: (_c: string, _a: string[], o: { cwd: string; env: Record<string, string> }) =>
      (child = closeStdinWin && process.platform === 'win32'
        ? spawn('python', ['-c', py], { cwd: o.cwd, env: { ...o.env, PATH: process.env.PATH ?? '' }, stdio: 'pipe' })
        : spawn(process.execPath, ['-e', `const say = () => ${say}; setInterval(() => {}, 1000); ${after}`], { cwd: o.cwd, env: { ...o.env, PATH: process.env.PATH ?? '' }, stdio: 'pipe' })),
  };
  fs.mkdirSync(deps.dataDir);
  const s = new AgySignIn(new AgyAccounts(deps), deps);
  t.after(() => {
    s.cancel();
    child?.kill('SIGKILL');
  });
  const view = await s.start('agy-ben', 'ben');
  assert.equal(view.state, 'link', view.error ?? '');
  return { s, view, child: child! };
}

test('w11767: a sign-in whose agy ends before the code is written fails, with no uncaught EPIPE', { timeout: 30_000 }, async (t) => {
  const { s, view, child } = await signIn(t, 'process.stdin.resume(); say();');
  endUnseen(child);
  const got = await s.code(view.id, '4/0AbCdEfGhIj');
  await settle();
  assert.equal(got.view.state, 'failed');
  assert.match(got.view.error ?? '', /did not finish the sign-in/);
});

test('w11767: a sign-in whose agy runs on but takes no input fails and says why', { timeout: 30_000 }, async (t) => {
  const { s, view } = await signIn(t, `require('fs').closeSync(0); say();`, true);
  const got = await s.code(view.id, '4/0AbCdEfGhIj');
  assert.equal(got.view.state, 'failed');
  assert.match(got.view.error ?? '', /agy still runs but takes no more input/);
});
