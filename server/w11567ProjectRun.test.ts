/** w11567 step 3c: two projects' work side by side in one process, each with its own login, git launcher, fence and Claude folder. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { hostEnv } from '../machine/agentHost.ts';
import { daemonRawGit } from '../machine/sandboxes.ts';
import { fenced } from '../machine/fencedTestKit.ts';
import { ownGithub, useVaultGithub } from '../machine/vaultGithub.ts';
import { guardFiles } from './fenceGuard.ts';
import { ownGhEnv, setOwnGhEnv } from './ownGh.ts';
import { claudeDirNow, inProject, projectEnv, projectNow, type ProjectRun, setProjectToken } from './projectRun.ts';
import { launchTurn } from './sessions.ts';
import { gitFence, gitFenceSync, launchedProgram, ownGitEnvNow, setGitLauncher, setOwnGitEnv, workersReach } from './safeGit.ts';
import { endSpawnThreadForTest, execFileOffThread, useSpawnThread } from './spawnThread.ts';

const STARTED_WITH = 'this-is-no-token';
/** This process as a child daemon starts: a GH_TOKEN that is none. */
function noLogin(t: { after(f: () => void): void }): void {
  const had = process.env.GH_TOKEN;
  process.env.GH_TOKEN = STARTED_WITH;
  t.after(() => {
    if (had === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = had;
  });
}
const tick = () => new Promise((r) => setTimeout(r, 1));

test('two projects at once: each git call has its own launcher, home and token, in all it awaits', async (t) => {
  noLogin(t);
  const work = (name: string) =>
    inProject({}, async () => {
      setOwnGitEnv({ HOME: `/${name}` });
      setGitLauncher(() => ({ cmd: `/${name}/fence`, pre: ['--'], open: [path.resolve(`/${name}/runs`)] }));
      setProjectToken(`token-${name}`);
      for (let i = 0; i < 5; i++) {
        await tick();
        const f = await gitFence(['version']);
        assert.deepEqual([f.launch?.cmd, f.env.HOME, f.env.GH_TOKEN], [`/${name}/fence`, `/${name}`, `token-${name}`]);
        assert.equal(launchedProgram('x', [])?.cmd, `/${name}/fence`);
        assert.deepEqual([workersReach(path.resolve('/a/runs/x')), workersReach(path.resolve('/b/runs/x'))], [name === 'a', name === 'b']);
        assert.deepEqual(ownGhEnv('a test'), { GH_TOKEN: `token-${name}` });
      }
    });
  await Promise.all([work('a'), work('b')]);
  assert.deepEqual([launchedProgram('x', []), ownGitEnvNow(), ownGhEnv('a test')], [undefined, undefined, {}], 'nothing of theirs is left to other work');
  assert.equal(process.env.GH_TOKEN, STARTED_WITH);
});

test('the token stands in for the one the process started with, never for one the caller gave', (t) => {
  noLogin(t);
  assert.equal(projectEnv(), process.env, 'no project value: the environment as it is');
  inProject({}, () => {
    setProjectToken('project');
    const git = (env?: Record<string, string | undefined>) => gitFenceSync(['status'], env && { env }).env.GH_TOKEN;
    assert.equal(git(), 'project');
    assert.equal(git({ ...process.env, X: '1' }), 'project');
    assert.equal(git({ ...process.env, GH_TOKEN: '' }), '', 'a call that is to have none');
    assert.equal(git({ ...process.env, GH_TOKEN: 'given' }), 'given');
    assert.equal(git({ PATH: '/bin' }), undefined);
    // An agent host's: as the daemon's own environment gave it, and the fenced run's own or none.
    assert.equal(hostEnv({ env: {} }).GH_TOKEN, 'project');
    assert.notEqual(hostEnv({ childFenced: true, env: {} }).GH_TOKEN, 'project');
    assert.equal(ownGitEnvNow(), undefined, "a token is not in what a host's start record is made from");
    setOwnGhEnv(() => ({ GH_TOKEN: 'vault' }));
    assert.equal(ownGhEnv('a test').GH_TOKEN, 'vault', "the vault's comes first");
  });
});

test("each project's vault token is its own, and a late callback still has it", async () => {
  const ask = () => [ownGhEnv('a test').GH_TOKEN, gitFenceSync(['fetch', 'origin'], { env: { PATH: '/bin' } }).env.GH_TOKEN];
  const start = (token: string) =>
    inProject({}, () => {
      useVaultGithub(() => {}, 5);
      ownGithub().set({ token, label: token });
      return new Promise<unknown>((r) => setTimeout(() => r(ask()), 5));
    });
  assert.deepEqual(await Promise.all([start('ghp_FAKEone1'), start('ghp_FAKEtwo2')]), [['ghp_FAKEone1', 'ghp_FAKEone1'], ['ghp_FAKEtwo2', 'ghp_FAKEtwo2']]);
  assert.equal(ownGithub().token, undefined);
});

test("a project's Claude Code folder is its own, and the process's without one", () => {
  assert.equal(claudeDirNow(), process.env.CLAUDE_CONFIG_DIR);
  inProject({ claudeDir: '/p/claude' }, () => {
    assert.equal(claudeDirNow(), '/p/claude');
    assert.equal(hostEnv({ env: {} }).CLAUDE_CONFIG_DIR, '/p/claude');
  });
});

test("two projects' file calls each go through their own fence, side by side", async (t) => {
  const a = fenced(t);
  const b = fenced(t);
  if ('skip' in a || 'skip' in b) return t.skip('skip' in a ? a.skip : 'no second fence');
  const undo = guardFiles();
  t.after(undo);
  const pa: ProjectRun = { gitLauncher: () => a.launch };
  const pb: ProjectRun = { gitLauncher: () => b.launch };
  const write = (p: ProjectRun, file: string) => inProject(p, () => fs.promises.writeFile(file, 'x').then(() => 'done', (e: { code?: string }) => String(e.code)));
  for (let i = 0; i < 3; i++) {
    const got: string[] = await Promise.all([write(pa, path.join(a.inside, `f${i}`)), write(pb, path.join(b.inside, `f${i}`))]);
    assert.deepEqual(got, ['done', 'done']);
  }
  // The fence of one is no way into a folder of the other's runs, and work of no project is not held by either.
  inProject(pa, () => assert.equal(workersReach(path.join(b.inside, 'f0')), false));
  assert.equal(projectNow().gitLauncher, undefined);
  assert.equal(fs.readFileSync(path.join(b.inside, 'f2'), 'utf8'), 'x');
});

test("the spawn thread, made by one project's call, answers another's call and tells its pid in that one's own work", async (t) => {
  useSpawnThread(true);
  t.after(async () => {
    useSpawnThread(false);
    await endSpawnThreadForTest();
  });
  const seen = (name: string) =>
    inProject({ name }, () =>
      new Promise<unknown>((resolve) => {
        let pid: string | undefined;
        execFileOffThread(process.execPath, ['-e', ''], { onPid: () => (pid = projectNow().name) }, (err) => resolve([err, pid, projectNow().name]));
      }));
  assert.deepEqual(await seen('first'), [null, 'first', 'first']);
  assert.deepEqual(await Promise.all([seen('a'), seen('b')]), [[null, 'a', 'a'], [null, 'b', 'b']]);
});

test("an agent's launch that waited for its turn starts in its own project's work, whoever's launch let it go", async () => {
  const launch = (name: string) => inProject({ name }, () => launchTurn(async () => (await tick(), projectNow().name)));
  assert.deepEqual(await Promise.all([launch('a'), launch('b'), launch('c')]), ['a', 'b', 'c']);
});

test('git gets the environment as it is at the call, not as it was when the file was loaded', async (t) => {
  const had = process.env.GIT_AUTHOR_NAME;
  t.after(() => (had === undefined ? delete process.env.GIT_AUTHOR_NAME : (process.env.GIT_AUTHOR_NAME = had)));
  process.env.GIT_AUTHOR_NAME = 'Late';
  const r = await daemonRawGit(['-c', 'user.email=t@example.com', 'var', 'GIT_AUTHOR_IDENT']);
  assert.match(r.stdout, /^Late </, r.stderr);
});
