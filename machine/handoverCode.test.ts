// w11573, case 8 of docs/two-portals-first-connection.md: a computer with a connected full-profile project does not go to code from
// before two portals could share a computer. The rule itself, and the installer's `--source` (the update over the link is in
// server/machineLink.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../server/testTmp.ts';
import { layoutOf, updateSource } from '../scripts/worker/worker.ts';
import { childrenFile } from './childDaemons.ts';
import { HANDOVER_FILE, handoverProblem } from './handoverCode.ts';

const record = (profile: string) => ({ project: 'game', profile, cap: 2, reserve: 1, assignedAt: '2026-12-26T00:00:00.000Z' });
const listed = (dir: string, profile?: string) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(childrenFile(dir), JSON.stringify(profile ? [record(profile)] : []));
};

test('w11573 case 8: old code is refused only while a full-profile project is connected, or when that cannot be read', async () => {
  const dir = tmpDir('ff-handover-');
  const old = () => handoverProblem(dir, 'the code', () => false);
  assert.equal(await old(), undefined, 'no project ever connected');
  listed(dir);
  assert.equal(await old(), undefined, 'none connected');
  listed(dir, 'light');
  assert.equal(await old(), undefined, 'a project that shares no sandboxes');
  listed(dir, 'full');
  assert.match((await old())!, /"game" is connected here: disconnect it from this computer first/);
  assert.equal(await handoverProblem(dir, 'the code', () => true), undefined, 'code that shares a root');
  fs.writeFileSync(childrenFile(dir), '{ torn');
  assert.match((await old())!, /nothing was changed/);
  assert.equal(await handoverProblem(dir, 'the code', () => true), undefined);
});

test('w11573 case 8: the installer refuses old code given by --source, and takes it once the project is disconnected', async () => {
  const tmp = tmpDir('ff-handover-src-');
  const l = layoutOf(path.join(tmp, 'ffw'));
  const source = path.join(tmp, 'src');
  fs.mkdirSync(path.join(source, 'machine'), { recursive: true });
  fs.writeFileSync(path.join(source, 'machine', 'daemon.ts'), '');
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd: source, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'old');
  const update = () => updateSource(l, { source } as Parameters<typeof updateSource>[1], 'http://127.0.0.1:1');
  listed(l.daemon, 'full');
  await assert.rejects(update(), /disconnect it from this computer first/);
  listed(l.daemon);
  assert.equal((await update()).from, source);
  listed(l.daemon, 'full');
  fs.writeFileSync(path.join(source, ...HANDOVER_FILE.split('/')), '');
  assert.equal((await update()).from, source, 'code that shares a root');
});
