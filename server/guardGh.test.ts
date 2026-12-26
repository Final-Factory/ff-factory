import assert from 'node:assert/strict';
import test from 'node:test';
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
