import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { noFollowDelete } from '../machine/noFollowDelete.ts';

// w8101 (review w8203): the old cache\uv is deleted by the daemon without following a junction anywhere in it, a
// read-only file and a deep tree included; what a junction leads to stays whole.
test('w8101 (w8203): noFollowDelete deletes a tree and never what a junction or link in it leads to', { skip: process.platform !== 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nofollow-'));
  try {
    const keep = path.join(tmp, 'keep');
    fs.mkdirSync(path.join(keep, 'deep'), { recursive: true });
    fs.writeFileSync(path.join(keep, 'precious.txt'), 'x');
    fs.writeFileSync(path.join(keep, 'deep', 'more.txt'), 'y');
    const top = path.join(tmp, 'uv-old-1');
    const deep = path.join(top, 'archive-v0', 'a', 'b', 'c');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'f.whl'), 'z');
    fs.writeFileSync(path.join(top, 'ro.txt'), 'r');
    fs.chmodSync(path.join(top, 'ro.txt'), 0o444);
    fs.symlinkSync(keep, path.join(top, 'archive-v0', 'jn'), 'junction');
    fs.symlinkSync(keep, path.join(deep, 'jn2'), 'junction');
    assert.equal(await noFollowDelete(top, 120_000), undefined);
    assert.equal(fs.existsSync(top), false);
    assert.deepEqual([fs.readFileSync(path.join(keep, 'precious.txt'), 'utf8'), fs.readFileSync(path.join(keep, 'deep', 'more.txt'), 'utf8')], ['x', 'y']);
    // A top that is itself a junction goes as itself.
    const jtop = path.join(tmp, 'uv-old-2');
    fs.symlinkSync(keep, jtop, 'junction');
    assert.equal(await noFollowDelete(jtop, 120_000), undefined);
    assert.equal(fs.existsSync(path.join(keep, 'precious.txt')), true);
    // Nothing there: said, not thrown.
    assert.match((await noFollowDelete(path.join(tmp, 'none'), 120_000))!, /not deleted whole: .*failed=1 first=could not open/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// w8101 (review w8212): the daemon makes cache\uv with its label in the same call (never inheriting its parent's), and
// holds it open for each run so nothing can move it aside; a junction is never held. Low here (LW): a test may run at Low.
test('w8101 (w8212): makeLabelledDir labels at birth and refuses a taken name; holdDir blocks a move and refuses a junction', { skip: process.platform !== 'win32' }, async () => {
  const { makeLabelledDir, holdDir } = await import('../machine/uvDirWin.ts');
  const { execFileSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvdir-'));
  try {
    const d = path.join(tmp, 'uv');
    assert.equal(await makeLabelledDir(d, 'S:(ML;OICI;NW;;;LW)'), undefined);
    const label = execFileSync('icacls', [d]).toString().split(/\r?\n/).find((l) => /Mandatory Label/.test(l)) ?? '';
    assert.match(label, /Low Mandatory Level:\(OI\)\(CI\)\(NW\)/);
    assert.doesNotMatch(label, /\(I\)/, 'its own label, not inherited');
    assert.match((await makeLabelledDir(d, 'S:(ML;OICI;NW;;;LW)'))!, /Win32 error 183/);
    const h = await holdDir(d);
    assert.ok('id' in h, JSON.stringify(h));
    const again = await holdDir(d);
    assert.ok('id' in again && again.id === h.id, 'the same folder, the same id');
    again.release();
    assert.throws(() => fs.renameSync(d, `${d}-moved`), /EBUSY|EPERM/);
    h.release();
    await new Promise((r) => setTimeout(r, 1500));
    fs.renameSync(d, `${d}-moved`);
    fs.mkdirSync(d);
    const other = await holdDir(d);
    assert.ok('id' in other && other.id !== h.id, 'another folder, another id');
    other.release();
    fs.symlinkSync(`${d}-moved`, path.join(tmp, 'jn'), 'junction');
    assert.match((await holdDir(path.join(tmp, 'jn')) as { refuse: string }).refuse, /a link, a junction or a file/);
    assert.match((await holdDir(path.join(tmp, 'none')) as { refuse: string }).refuse, /could not open it/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
