import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { homeSecrets, rememberLinkedProjects } from './secretGuard.ts';
import { tmpDir } from './testTmp.ts';

test('w11167: the portal asks where a linked projects folder leads at its start, and an agent\'s start makes no file call for it', async () => {
  const dir = tmpDir('linked-');
  const home = path.join(dir, 'home');
  const real = path.join(dir, 'real');
  fs.mkdirSync(home);
  fs.mkdirSync(real);
  const link = path.join(home, 'projects');
  fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  const secrets = () => homeSecrets({ CLAUDE_CONFIG_DIR: home });
  const looked = secrets();
  assert.ok(looked.includes(fs.realpathSync.native(real)), 'looks itself while nothing is remembered');
  await rememberLinkedProjects(home);
  fs.rmSync(link, { recursive: true }); // gone from disk: only a remembered answer still names it
  assert.deepEqual(secrets(), looked);
  // A home it was not told of is looked at, never taken as having none.
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(real, path.join(other, 'projects'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.ok(homeSecrets({ CLAUDE_CONFIG_DIR: other }).includes(fs.realpathSync.native(real)));
});
