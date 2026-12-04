// w8133: an FFU release or a new play build is routed to ffu's play.yml, not to FF1's release lanes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RELEASE_RULES } from './releaseLanes.ts';

test('read_rules release says an FFU release and a play build run ffu play.yml, not FF1 lanes (w8133)', () => {
  const ffu = RELEASE_RULES.split('\n').find((l) => l.startsWith('AN FFU RELEASE'));
  assert.ok(ffu, 'the FFU paragraph is in RELEASE_RULES');
  assert.match(ffu, /gh workflow run play\.yml -R Final-Factory\/ffu -f release=true/);
  assert.match(ffu, /"A new play build".*gh workflow run play\.yml -R Final-Factory\/ffu`.*-f force=true/);
  assert.match(ffu, /no trigger-ci-release\.sh.*no Steam, no #dev-patch-notes post/);
  assert.match(ffu, /never an override/);
  assert.match(ffu, /docs\/releases\.md/);
  assert.ok(ffu.endsWith('any notes.'), 'the FFU paragraph ends its own line');
  assert.ok(RELEASE_RULES.split('\n').some((l) => l.startsWith('LIVE MEANS LANDED')), "FF1's rule keeps its own line");
});
