import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tmpDir } from './testTmp.ts';
import { appVersion, portalCommit, warmVersion } from './version.ts';

test('w11167: warmVersion reads both ids once off the main thread, and appVersion and portalCommit answer from it', async () => {
  delete process.env.FFSB_GIT_SHA;
  const root = tmpDir('version-');
  const git = (...a: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', windowsHide: true }).trim();
  fs.writeFileSync(path.join(root, 'package.json'), '{"version":"9.8.7"}');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'x');
  const head = git('rev-parse', 'HEAD');
  assert.equal(await warmVersion(root), head);
  // This checkout's own ids are others: these came from the warm-up, and no git ran for them.
  assert.equal(portalCommit(), head);
  assert.equal(appVersion().version, '9.8.7');
  assert.ok(head.startsWith(appVersion().sha!));
});
