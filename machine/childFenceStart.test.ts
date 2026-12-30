/** w11555: a light child with every run fenced starts on an empty root, in the order of the daemon's own start (daemon.ts, its end). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import { filesGuarded, guardFiles } from '../server/fenceGuard.ts';
import { setGitLauncher } from '../server/safeGit.ts';
import { tmpDir } from '../server/testTmp.ts';
import { SANDBOX_EXEC } from '../server/workerFence.ts';
import { FF_LANDLOCK, LOCK_PYTHON } from './writeLock.ts';

const noFence = (): string | undefined => {
  if (process.platform === 'linux') return Number(spawnSync(LOCK_PYTHON, [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout) > 0 ? undefined : 'this kernel has no Landlock';
  if (process.platform === 'darwin') return spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0 ? undefined : 'already inside a sandbox: sandbox-exec cannot nest';
  return undefined;
};

test("the fence is made once, not again by each file call its making makes, and a fresh root gets its folders", async (t) => {
  const none = noFence();
  if (none) return t.skip(none);
  const dir = fs.realpathSync.native(process.platform === 'win32' ? tmpDir('w11555-start-') : tmpDir('w11555-start-', t));
  const root = path.join(dir, 'ff-demo');
  // As the parent makes it (childDaemons.ts).
  for (const d of [path.join(dir, 'home'), path.join(root, 'daemon', 'logs'), path.join(root, 'secrets')]) fs.mkdirSync(d, { recursive: true });
  if (process.platform === 'linux') {
    // A root from before the lock: the transcripts its runs left move too.
    fs.mkdirSync(path.join(root, 'claude', 'projects', '-p'), { recursive: true });
    fs.writeFileSync(path.join(root, 'claude', 'projects', '-p', 'one.jsonl'), 'said');
  }
  if (process.platform === 'win32') {
    // A root from before the fence, on a computer with an editor: its fence and the caches need folders the runs write.
    fs.mkdirSync(path.join(root, 'cache'));
    fs.mkdirSync(path.join(dir, 'editors', '6000.0.1f1', 'Editor'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'editors', '6000.0.1f1', 'Editor', 'Unity.exe'), 'x');
  }
  for (const k of Object.keys(process.env)) if (/^(FF_|CLAUDE)/.test(k)) delete process.env[k];
  process.env.HOME = path.join(dir, 'home');
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  const { Daemon, useChildLogins, withRootDefaults } = await import('./daemon.ts');
  const cfg = withRootDefaults({
    portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), project: 'demo',
    childFenceMode: 'on', childGithubMode: 'on', projectsWithoutSocketFence: true,
    parentAdmission: path.join(root, 'secrets', 'channel.json'), claude: process.platform === 'win32' ? process.execPath : 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, leftovers: false,
    sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 },
    ...(process.platform === 'darwin' ? { workerFence: 'seatbelt' } : process.platform === 'win32' ? { workerIntegrity: 'low', unityEditorRoot: path.join(dir, 'editors') } : { writeLock: true, transcriptLock: 'on' }),
  } as never);
  useChildLogins(cfg);
  assert.ok(filesGuarded(), 'the settings above make a fenced light child');
  const d = new Daemon(cfg, (() => ({ stop() {} })) as never, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as never) as unknown as {
    childGit(): { cmd?: string; refuse?: string }; light: { make(id: string): Promise<string> };
    lowSetup(): Promise<void>; low?: { editor?: unknown }; lowWhy?: string; timers: NodeJS.Timeout[];
  };
  t.after(async () => {
    d.timers.forEach((x) => clearInterval(x));
    // Its helpers run from the root's own tools on Windows, which removes no folder with a running program in it.
    setGitLauncher(undefined);
    guardFiles()();
    await stopLanesForTests();
  });
  let calls = 0;
  setGitLauncher(() => (calls++, d.childGit()) as never);
  // Windows makes its fence's own programs first, in folders of the daemon's; nothing the runs may write in may stop it.
  if (process.platform === 'win32') {
    assert.match(String(d.childGit().refuse), /no Low node/);
    await d.lowSetup();
    assert.ok(d.low, String(d.lowWhy));
    assert.ok(d.low.editor, 'the editors start inside it too');
    calls = 0;
  }
  const first = d.childGit();
  assert.equal(first.refuse, undefined);
  assert.ok(calls < 200, `${calls} asks for the launcher while the fence was made`);

  await d.light.make('agent1');
  assert.ok(fs.statSync(path.join(root, 'sandboxes', 'agent-work', 'agent1')).isDirectory());
  for (const [i, sub] of ['unity-slots', 'ffu-sandboxes', 'test-history'].entries()) {
    fs.mkdirSync(path.join(root, sub, 'a', String(i)), { recursive: true });
    assert.ok(fs.existsSync(path.join(root, sub, 'a', String(i))), sub);
  }
  if (process.platform === 'linux') {
    assert.ok(fs.statSync(path.join(root, 'cache', 'slots')).isDirectory(), 'the caches the lock names');
    assert.ok(fs.lstatSync(path.join(root, 'claude', 'projects')).isSymbolicLink(), 'the transcripts moved, inside the fence');
    assert.equal(fs.readFileSync(path.join(root, 'transcripts', '-p', 'one.jsonl'), 'utf8'), 'said');
  }
  if (process.platform === 'win32') for (const c of ['cache/slots', 'cache/xdg', 'home/.unity-mcp']) assert.ok(fs.statSync(path.join(root, c)).isDirectory(), c);
  else assert.ok(os.homedir().startsWith(dir));
});
