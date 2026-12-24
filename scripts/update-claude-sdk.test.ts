// w10067: unit tests for scripts/update-claude-sdk.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNewerSemver, syncClaudePin } from './update-claude-sdk.ts';

test('w10067: isNewerSemver compares major, minor and patch numerically', () => {
  assert.equal(isNewerSemver('0.3.354', '0.3.323'), true);
  assert.equal(isNewerSemver('0.4.0', '0.3.354'), true);
  assert.equal(isNewerSemver('1.0.0', '0.9.999'), true);
  assert.equal(isNewerSemver('0.3.354', '0.3.354'), false);
  assert.equal(isNewerSemver('0.3.323', '0.3.354'), false);
  assert.equal(isNewerSemver('0.3.100', '0.3.99'), true);
  assert.equal(isNewerSemver('0.3.354-beta.1', '0.3.354'), false);
});

test('w10067: syncClaudePin updates UNIX_PINS.claude and is idempotent', () => {
  const sample = `const UNIX_PINS = { daemonNode: '24.22.1', claude: '2.1.323', gh: '2.106.0' };\n`;
  const r = syncClaudePin(sample, '2.1.354');
  assert.equal(r.changed, true);
  assert.equal(r.from, '2.1.323');
  assert.equal(r.updated, `const UNIX_PINS = { daemonNode: '24.22.1', claude: '2.1.354', gh: '2.106.0' };\n`);

  const same = syncClaudePin(r.updated, '2.1.354');
  assert.equal(same.changed, false);
  assert.equal(same.updated, r.updated);

  assert.throws(() => syncClaudePin('const OTHER = {};', '2.1.354'), /UNIX_PINS\.claude/);
});
