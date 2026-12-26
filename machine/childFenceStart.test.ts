/** w11555: a light child with every run fenced starts on an empty root, in the order of the daemon's own start (daemon.ts, its end). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { filesGuarded } from '../server/fenceGuard.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { SANDBOX_EXEC } from '../server/workerFence.ts';
import { FF_LANDLOCK, LOCK_PYTHON } from './writeLock.ts';

const noFence = (): string | undefined => {
  if (process.platform === 'linux') return Number(spawnSync(LOCK_PYTHON, [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout) > 0 ? undefined : 'this kernel has no Landlock';
  if (process.platform === 'darwin') return spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0 ? undefined : 'already inside a sandbox: sandbox-exec cannot nest';
  return 'the Low fence is set up over minutes, not at the first use';
};

test("the fence is made once, not again by each file call its making makes, and a fresh root gets its folders", async (t) => {
  const none = noFence();
  if (none) return t.skip(none);
  const dir = fs.realpathSync.native(tmpDir('w11555-start-', t));
  const root = path.join(dir, 'ff-demo');
  // As the parent makes it (childDaemons.ts).
  for (const d of [path.join(dir, 'home'), path.join(root, 'daemon', 'logs'), path.join(root, 'secrets')]) fs.mkdirSync(d, { recursive: true });
  for (const k of Object.keys(process.env)) if (/^(FF_|CLAUDE)/.test(k)) delete process.env[k];
  process.env.HOME = path.join(dir, 'home');
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  const { Daemon, useChildLogins, withRootDefaults } = await import('./daemon.ts');
  const cfg = withRootDefaults({
    portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), project: 'demo',
    childFenceMode: 'on', childGithubMode: 'on', projectsWithoutSocketFence: true,
    parentAdmission: path.join(root, 'secrets', 'channel.json'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, leftovers: false,
    sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 },
    ...(process.platform === 'darwin' ? { workerFence: 'seatbelt' } : { writeLock: true, transcriptLock: 'on' }),
  } as never);
  useChildLogins(cfg);
  assert.ok(filesGuarded(), 'the settings above make a fenced light child');
  const d = new Daemon(cfg, (() => ({ stop() {} })) as never, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as never) as unknown as {
    childGit(): { cmd?: string; refuse?: string }; light: { create(id: string): string };
  };
  let calls = 0;
  setGitLauncher(() => (calls++, d.childGit()) as never);
  const first = d.childGit();
  assert.equal(first.refuse, undefined);
  assert.ok(calls < 200, `${calls} asks for the launcher while the fence was made`);

  d.light.create('agent1');
  assert.ok(fs.statSync(path.join(root, 'sandboxes', 'agent-work', 'agent1')).isDirectory());
  for (const [i, sub] of ['unity-slots', 'ffu-sandboxes', 'test-history'].entries()) {
    fs.mkdirSync(path.join(root, sub, 'a', String(i)), { recursive: true });
    assert.ok(fs.existsSync(path.join(root, sub, 'a', String(i))), sub);
  }
  if (process.platform === 'linux') {
    assert.ok(fs.statSync(path.join(root, 'cache', 'slots')).isDirectory(), 'the caches the lock names');
    assert.ok(fs.lstatSync(path.join(root, 'claude', 'projects')).isSymbolicLink(), 'the transcripts moved, inside the fence');
    assert.ok(fs.statSync(path.join(root, 'transcripts')).isDirectory());
  }
  assert.ok(os.homedir().startsWith(dir));
});
