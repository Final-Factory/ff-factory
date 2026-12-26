/**
 * w11579: a full-profile project's daemon shares the computer's work folder with the main daemon. Its workers start inside
 * the fence the main daemon set up, in a game sandbox and in a light folder, write their own caches and are refused the rest.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import type { LaunchSpec } from '../server/launch.ts';
import { tmpDir } from '../server/testTmp.ts';
import { fenceSpawner, SANDBOX_EXEC } from '../server/workerFence.ts';
import { ownTempSpawner } from './ownTempWin.ts';
import { fullChildConfig } from './childDaemons.ts';
import { FF_LANDLOCK, LOCK_PYTHON, writeLockSpawner } from './writeLock.ts';

const noFence = (): string | undefined => {
  if (process.platform === 'linux') return Number(spawnSync(LOCK_PYTHON, [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout) > 0 ? undefined : 'this kernel has no Landlock';
  if (process.platform === 'darwin') return spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0 ? undefined : 'already inside a sandbox: sandbox-exec cannot nest';
  return undefined;
};

type Internals = {
  fence: { state: { state: string; why?: string } };
  fenceSetup(): Promise<void>;
  prepareRun(id: string, spec: LaunchSpec): Promise<void>;
  runSpec(info: { id: string }, spec: LaunchSpec): LaunchSpec;
  light: { create(id: string): string };
  sharedLock: string;
  storeLock: { locked: boolean };
  timers: NodeJS.Timeout[];
};

const TRY = `const fs = require('fs'), path = require('path'); const out = {};
for (const p of JSON.parse(process.argv[1])) { try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); out[p] = 'wrote'; } catch (e) { out[p] = e.code; } }
process.stdout.write(JSON.stringify(out));`;

/** Starts a program just as the worker's claude would start (server/launch.ts), and says what each write did. */
async function tryWrites(launch: LaunchSpec, files: string[]): Promise<Record<string, string>> {
  const command = process.platform === 'win32' ? launch.claudeExecutable! : process.execPath;
  const env = { ...process.env, ...launch.env } as Record<string, string>;
  const o = { command, args: ['-e', TRY, JSON.stringify(files)], cwd: launch.cwd, env, signal: new AbortController().signal };
  const spawner = process.platform === 'darwin' ? fenceSpawner(launch.fence!) : process.platform === 'linux' ? writeLockSpawner(launch.writeLock!, {}) : ownTempSpawner(launch.ownTemp!);
  const child = spawner(o as never) as unknown as import('node:child_process').ChildProcess;
  let text = '';
  child.stdout!.on('data', (c) => (text += c));
  child.stdin!.end();
  const code = await new Promise((r) => child.once('exit', r));
  assert.equal(code, 0, text);
  return JSON.parse(text);
}

test('a project daemon on a shared root starts its workers inside the main fence', async (t) => {
  const none = noFence();
  if (none) return t.skip(none);
  const dir = fs.realpathSync.native(process.platform === 'win32' ? tmpDir('w11579-') : tmpDir('w11579-', t));
  const root = path.join(dir, 'ffw');
  const childDir = path.join(dir, 'ff-final-factory');
  for (const d of ['home', 'ffw/daemon/logs', 'ffw/secrets', 'ffw/sandboxes/slot1', 'ffw/sandboxes/slot2', 'ffw/players', 'ffw/seed', 'ffw/tools', 'ffw/cache/uv', 'ff-final-factory/daemon/logs', 'ff-final-factory/secrets']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', path.join(root, 'repo')]).status, 0);
  if (process.platform === 'win32') {
    fs.mkdirSync(path.join(dir, 'editors', '6000.0.1f1', 'Editor'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'editors', '6000.0.1f1', 'Editor', 'Unity.exe'), 'x');
  }
  for (const k of Object.keys(process.env)) if (/^(FF_|CLAUDE)/.test(k)) delete process.env[k];
  process.env.HOME = path.join(dir, 'home');
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  const { Daemon, withRootDefaults } = await import('./daemon.ts');
  const main = withRootDefaults({
    portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), projectsWithoutSocketFence: true,
    claude: process.platform === 'win32' ? process.execPath : 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, leftovers: false,
    sharedLock: 'on', storeLock: 'on',
    sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 },
    ...(process.platform === 'darwin' ? { workerFence: 'seatbelt' } : process.platform === 'win32' ? { workerIntegrity: 'low', unityEditorRoot: path.join(dir, 'editors') } : { writeLock: true, transcriptLock: 'on' }),
  } as never);
  const make = (cfg: unknown) => {
    const d = new Daemon(cfg as never, (() => ({ stop() {} })) as never, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as never) as unknown as Internals;
    t.after(() => d.timers.forEach((x) => clearInterval(x)));
    return d;
  };
  t.after(() => stopLanesForTests());
  const parent = make(main);
  await parent.fenceSetup();
  assert.equal(parent.fence.state.state, 'on', JSON.stringify(parent.fence.state));
  const child = make(withRootDefaults({ ...fullChildConfig(main, 'final-factory', 4, childDir), token: 'x' } as never));
  await child.fenceSetup();
  const problems: string[] = [];
  if (child.fence.state.state !== 'on') problems.push(`the project's fence: ${JSON.stringify(child.fence.state)}`);

  child.light.create('agent1');
  for (const [sandbox, cwd] of [['slot1', path.join(root, 'sandboxes', 'slot1')], ['agent1', path.join(root, 'sandboxes', 'agent-work', 'agent1')]]) {
    try {
      const spec = { cwd, sandbox, env: {} } as unknown as LaunchSpec;
      await child.prepareRun(`s-${sandbox}`, spec);
      const launch = child.runSpec({ id: `s-${sandbox}` }, spec);
      const uv = launch.env!.UV_CACHE_DIR;
      if (!uv) problems.push(`${sandbox}: no uv cache of its own`);
      const may = [cwd, ...(uv ? [uv] : []), launch.env!.TMPDIR ?? launch.env!.TMP!].map((d) => path.join(d, 'made.txt'));
      const mayNot = ['ffw/repo/x', 'ffw/repo/.git/objects/x', 'ffw/players/x', 'ffw/seed/x', 'ffw/tools/x', 'ffw/cache/uv/x', 'ffw/secrets/x', 'ffw/daemon/x', 'ff-final-factory/daemon/x', 'ff-final-factory/secrets/x', 'home/x'].map((p) => path.join(dir, p));
      const did = await tryWrites(launch, [...may, ...mayNot]);
      for (const p of may) if (did[p] !== 'wrote') problems.push(`${sandbox}: may write ${p}: ${did[p]}`);
      for (const p of mayNot) if (did[p] === 'wrote') problems.push(`${sandbox}: wrote ${p}`);
    } catch (e) {
      problems.push(`${sandbox}: did not start: ${(e as Error).message}`);
    }
  }
  assert.deepEqual(problems, []);
});
