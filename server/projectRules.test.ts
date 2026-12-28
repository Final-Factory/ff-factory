import assert from 'node:assert/strict';
import test from 'node:test';
import { applyProjectRules, parseProjectRules, projectRulesReadBack } from '../shared/projectRules.ts';

test('w11556: project rules are read only in their exact form', () => {
  assert.deepEqual(parseProjectRules('demo:fence=on+github=warn'), { project: 'demo', rules: { childFenceMode: 'on', childGithubMode: 'warn' } });
  assert.deepEqual(parseProjectRules('final-factory:github=off'), { project: 'final-factory', rules: { childGithubMode: 'off' } });
  assert.deepEqual(parseProjectRules('demo:program=main+fence=on'), { project: 'demo', rules: { childProgram: 'main', childFenceMode: 'on' } });
  for (const bad of [undefined, 3, '', 'demo:program=on', 'demo:fence=main', 'demo:program=main+program=own', 'demo', 'demo:', 'demo:fence', 'demo:fence=ON', 'demo:fence=enforce', 'demo:fence=on+fence=off', 'demo:fence=on+', 'demo:other=on', 'Demo:fence=on', '__proto__:fence=on', 'demo:fence=on github=on', 'demo:fence=on\n', 'demo:fence=on;ls', 'demo:fence=$(ls)'])
    assert.equal(parseProjectRules(bad), undefined, String(bad));
});

test("w11556: only the named rules of the named project move; the computer's own keys and the other projects stay", () => {
  const cfg = { childFenceMode: 'warn', childGithubMode: 'on', childRuleModes: { demo: { childGithubMode: 'warn' }, other: { childFenceMode: 'on' } }, x: 1 };
  const before = structuredClone(cfg);
  assert.equal(applyProjectRules(cfg, undefined), cfg);
  assert.deepEqual(applyProjectRules(cfg, 'demo:fence=on'), { ...before, childRuleModes: { demo: { childGithubMode: 'warn', childFenceMode: 'on' }, other: { childFenceMode: 'on' } } });
  assert.deepEqual(cfg, before, 'the config given is not changed');
  assert.deepEqual(applyProjectRules({}, 'demo:github=off'), { childRuleModes: { demo: { childGithubMode: 'off' } } });
  assert.deepEqual(applyProjectRules({}, 'constructor:fence=on'), { childRuleModes: { constructor: { childFenceMode: 'on' } } });
  for (const childRuleModes of ['on', [], { demo: 'on' }]) assert.throws(() => applyProjectRules({ childRuleModes }, 'demo:fence=on'), /by hand first/);
  assert.throws(() => applyProjectRules({}, 'demo'), /project rules:/);
});

test('w11556: the read-back says what is on disk and whether the project is connected', () => {
  const on = applyProjectRules({ childFenceMode: 'warn' }, 'demo:fence=on');
  assert.deepEqual(projectRulesReadBack(on, 'demo:fence=on', ['demo']), [
    'Project rules (read back from daemon.json): demo {"childFenceMode":"on"}, connected to this computer',
    'Project rules of the computer itself: childFenceMode "warn", childGithubMode unset',
  ]);
  assert.match(projectRulesReadBack(on, 'demo:fence=on', ['other'])[0], /NOT connected to this computer/);
  assert.match(projectRulesReadBack(on, 'demo:fence=on', undefined)[0], /could not be read/);
  assert.match(projectRulesReadBack({}, 'demo:fence=on', ['demo'])[0], /demo unset/);
});
