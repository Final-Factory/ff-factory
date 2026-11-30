import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isMusl, pinnedClaude } from './baseline.ts';
import { updateLocalPlugin } from './evidenceGate.ts';
import { REGISTER_ENV } from '../server/agentTools.ts';

// w7004 step 7: every claude FF Factory runs on a computer is the pinned one, the Agent SDK's binary, with its updater off.

test('w7004 step 7: on a musl Linux the pinned claude is the SDK\'s -musl build, then its glibc one; elsewhere never -musl', () => {
  const ids: string[] = [];
  const have = new Set<string>();
  const resolve = (id: string) => {
    ids.push(id);
    if (!have.has(id)) throw new Error('not installed');
    return `X/${id}`;
  };
  const isFile = () => true;
  have.add('@anthropic-ai/claude-agent-sdk-linux-x64-musl/package.json');
  have.add('@anthropic-ai/claude-agent-sdk-linux-x64/package.json');
  assert.equal(pinnedClaude('linux', 'x64', { resolve, isFile, musl: true }), path.join('X/@anthropic-ai/claude-agent-sdk-linux-x64-musl', 'claude'));
  assert.equal(pinnedClaude('linux', 'x64', { resolve, isFile, musl: false }), path.join('X/@anthropic-ai/claude-agent-sdk-linux-x64', 'claude'));
  have.delete('@anthropic-ai/claude-agent-sdk-linux-x64-musl/package.json');
  assert.equal(pinnedClaude('linux', 'x64', { resolve, isFile, musl: true }), path.join('X/@anthropic-ai/claude-agent-sdk-linux-x64', 'claude'), 'no -musl package: the glibc one, as before');
  ids.length = 0;
  assert.equal(pinnedClaude('darwin', 'arm64', { resolve: (id) => (ids.push(id), 'X/d/package.json'), isFile, musl: true }), path.join('X/d', 'claude'));
  assert.deepEqual(ids, ['@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json'], 'musl means nothing off Linux');
  const whys: string[] = [];
  assert.equal(pinnedClaude('linux', 'arm64', { resolve: () => { throw new Error('x'); }, isFile, musl: true, why: (w) => void whys.push(w) }), undefined);
  assert.deepEqual(whys, ['no @anthropic-ai/claude-agent-sdk-linux-arm64-musl or @anthropic-ai/claude-agent-sdk-linux-arm64 installed']);
  if (process.platform !== 'linux') assert.equal(isMusl(), false);
  // The lockfile carries both musl builds at the SDK's version, so npm ci can place them.
  const lock = fs.readFileSync(path.join(import.meta.dirname, '..', 'package-lock.json'), 'utf8');
  assert.ok(lock.includes('"node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl"') && lock.includes('"node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl"'));
});

test('w7004 step 7: the plugin update runs the pinned claude straight, with its updater off; the PATH claude only without one', () => {
  const calls: { cmd: string; args?: readonly string[]; env?: NodeJS.ProcessEnv; shell?: unknown }[] = [];
  const spawn = ((cmd: string, args: readonly string[] | object, opts?: { env?: NodeJS.ProcessEnv; shell?: unknown }) => {
    const a = Array.isArray(args) ? args : undefined;
    const o = (a ? opts : args) as { env?: NodeJS.ProcessEnv; shell?: unknown };
    calls.push({ cmd, args: a, env: o.env, shell: o.shell });
    return { status: 0, stdout: '', stderr: '' };
  }) as never;
  const exe = 'F:\\ffw\\daemon\\app\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe';
  assert.equal(updateLocalPlugin({ PATH: 'p' }, 'win32', exe, spawn), undefined);
  assert.deepEqual(calls.map((c) => [c.cmd, c.args?.join(' '), c.shell]), [
    [exe, 'plugin marketplace update final-factory-agents', undefined],
    [exe, 'plugin update ff-agents@final-factory-agents', undefined],
  ]);
  assert.ok(calls.every((c) => c.env?.DISABLE_AUTOUPDATER === '1' && c.env?.PATH === 'p'));
  calls.length = 0;
  updateLocalPlugin({}, 'win32', undefined, spawn);
  assert.equal(calls[0]!.cmd, 'claude plugin marketplace update final-factory-agents', 'no pinned claude: the PATH one, as before');
  assert.equal(calls[0]!.shell, true);
  assert.equal(calls[0]!.env?.DISABLE_AUTOUPDATER, '1');
  const flow = fs.readFileSync(path.join(import.meta.dirname, 'prFlow.ts'), 'utf8');
  assert.ok(flow.includes('updateLocalPlugin(process.env, process.platform, pinnedClaude())'), 'ff-pr passes the pinned claude');
});

test('w7004 step 7: worker.ts tools publishes the plugins with the pinned claude unless daemon.json turns it off, its updater off', () => {
  assert.equal(REGISTER_ENV.DISABLE_AUTOUPDATER, '1');
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'worker.ts'), 'utf8');
  assert.ok(src.includes("pinnedOff = j.pinnedClaude === 'off';") && src.includes('if (!pinnedOff) claude = pinnedClaude() ?? claude;'));
  assert.ok(src.indexOf('if (!pinnedOff) claude = pinnedClaude() ?? claude;') < src.indexOf('await publishAgentTools(l.root'), 'before the publish');
});
