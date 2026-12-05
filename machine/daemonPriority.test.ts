import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import { raiseDaemonPriority } from './daemonPriority.ts';

const P = os.constants.priority;

test('w8416: Windows raises a Normal daemon to AboveNormal', () => {
  let now = P.PRIORITY_NORMAL;
  const line = raiseDaemonPriority({ platform: 'win32', env: {}, get: () => now, set: (p) => (now = p) });
  assert.equal(now, P.PRIORITY_ABOVE_NORMAL);
  assert.match(line, /raised to AboveNormal/);
});

test('w8416: other platforms, FF_DAEMON_PRIORITY=normal and a daemon already higher are left alone', () => {
  for (const o of [
    { platform: 'linux' as const, env: {}, start: P.PRIORITY_NORMAL },
    { platform: 'darwin' as const, env: {}, start: P.PRIORITY_NORMAL },
    { platform: 'win32' as const, env: { FF_DAEMON_PRIORITY: 'Normal' }, start: P.PRIORITY_NORMAL },
    { platform: 'win32' as const, env: {}, start: P.PRIORITY_HIGH },
  ]) {
    let now = o.start;
    let sets = 0;
    raiseDaemonPriority({ platform: o.platform, env: o.env, get: () => now, set: (p) => { sets++; now = p; } });
    assert.equal(sets, 0, `${o.platform} ${JSON.stringify(o.env)}`);
    assert.equal(now, o.start);
  }
});

test('w8416: a refused setPriority is logged, not thrown', () => {
  const line = raiseDaemonPriority({ platform: 'win32', env: {}, get: () => P.PRIORITY_NORMAL, set: () => { throw new Error('EACCES'); } });
  assert.match(line, /could not raise it: EACCES/);
});
