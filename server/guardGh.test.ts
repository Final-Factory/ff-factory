import assert from 'node:assert/strict';
import test from 'node:test';
import { hostEnv } from '../machine/agentHost.ts';
import { NO_GITHUB_TOKEN } from '../shared/ghLogin.ts';
import { fencedGh, ghOffThread } from './guardGh.ts';
import { setGitLauncher } from './safeGit.ts';

test("w11555: the guard's gh starts inside its run's fence, with the run's GitHub settings and no other secret", async (t) => {
  t.after(() => setGitLauncher(undefined));
  const env = { PATH: '/bin', GH_TOKEN: 'run', GH_CONFIG_DIR: '/r/gh', FF_DAEMON_TOKEN: 'daemon', ANTHROPIC_API_KEY: 'k' };
  assert.equal(fencedGh('gh', ['pr', 'view'], env), undefined, 'outside a project it starts as it did');
  setGitLauncher(() => ({ cmd: '/fence', pre: ['--rw', '/r', '--'], env: { TMPDIR: '/r/tmp' } }));
  const p = fencedGh('/t/gh', ['pr', 'view'], env)!;
  assert.deepEqual([p.cmd, ...p.args], ['/fence', '--rw', '/r', '--', '/t/gh', 'pr', 'view']);
  const { NODE_V8_COVERAGE: _c, ...got } = p.env;
  assert.deepEqual(got, { PATH: '/bin', GH_TOKEN: 'run', GH_CONFIG_DIR: '/r/gh', TMPDIR: '/r/tmp' });
  setGitLauncher(() => ({ refuse: 'no fence' }));
  assert.deepEqual(await ghOffThread(['pr', 'view'], 1000), { code: -1, stdout: '', stderr: 'no fence' });
});

test("w11555: a fenced run sent without a token leaves its host none, not the project's last one", () => {
  const env = { PATH: '/bin', GH_TOKEN: 'last', GITHUB_TOKEN: 'last' };
  assert.deepEqual(hostEnv({ childFenced: true, env: {} }, env), { PATH: '/bin', GH_TOKEN: NO_GITHUB_TOKEN, GITHUB_TOKEN: '' });
  assert.equal(hostEnv({ childFenced: true, env: { GH_TOKEN: 'own' } }, env).GH_TOKEN, 'own');
  assert.equal(hostEnv({ env: {} }, env), env, 'any other daemon hands on its own');
});
