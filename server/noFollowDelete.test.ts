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

// w8101 (reviews w8212, w8213): the daemon makes cache\uv with its label in the same call (never inheriting its parent's)
// and reads its id from the handle that made it; it holds it open for each run so nothing can move it aside; a junction
// is never held. Low here (LW): a test may run at Low.
test('w8101 (w8212, w8213): makeLabelledDir labels at birth, answers the made folder\'s id and refuses a taken name; holdDir blocks a move, sees a swap and refuses a junction', { skip: process.platform !== 'win32' }, async () => {
  const { makeLabelledDir, holdDir } = await import('../machine/uvDirWin.ts');
  const { execFileSync } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uvdir-'));
  try {
    const d = path.join(tmp, 'uv');
    const made = await makeLabelledDir(d, 'S:(ML;OICI;NW;;;LW)');
    assert.ok('id' in made, JSON.stringify(made));
    const label = execFileSync('icacls', [d]).toString().split(/\r?\n/).find((l) => /Mandatory Label/.test(l)) ?? '';
    assert.match(label, /Low Mandatory Level:\(OI\)\(CI\)\(NW\)/);
    assert.doesNotMatch(label, /\(I\)/, 'its own label, not inherited');
    // STATUS_OBJECT_NAME_COLLISION: a name taken (by a worker's folder or junction) is never opened, only refused.
    assert.match((await makeLabelledDir(d, 'S:(ML;OICI;NW;;;LW)') as { refuse: string }).refuse, /NTSTATUS 0xC0000035/);
    const h = await holdDir(d);
    assert.ok('id' in h && h.id === made.id, `make's id is the held folder's id: ${JSON.stringify([made, h])}`);
    const again = await holdDir(d);
    assert.ok('id' in again && again.id === h.id, 'the same folder, the same id');
    await again.release();
    assert.throws(() => fs.renameSync(d, `${d}-moved`), /EBUSY|EPERM/);
    // w8252: release resolves once the holder has exited, so the folder moves at once, with no wait.
    await h.release();
    fs.renameSync(d, `${d}-moved`);
    fs.mkdirSync(d);
    // Review w8213's swap: the folder made is moved away and another put in its place; the hold sees another id than
    // the one make answered, so the daemon refuses the run (daemon.ts uvRunAs).
    const other = await holdDir(d);
    assert.ok('id' in other && other.id !== made.id, 'another folder, another id');
    await other.release();
    // w8252: and the temp folder is deleted at once (the finally's rmSync threw EPERM on CI while it was still held).
    fs.rmSync(`${d}-moved`, { recursive: true });
    fs.rmSync(d, { recursive: true });
    fs.mkdirSync(`${d}-moved`);
    // A junction put where the folder is to be made is refused, never followed or labelled.
    fs.symlinkSync(`${d}-moved`, path.join(tmp, 'jn0'), 'junction');
    assert.match((await makeLabelledDir(path.join(tmp, 'jn0'), 'S:(ML;OICI;NW;;;LW)') as { refuse: string }).refuse, /NTSTATUS 0xC0000035/);
    fs.symlinkSync(`${d}-moved`, path.join(tmp, 'jn'), 'junction');
    assert.match((await holdDir(path.join(tmp, 'jn')) as { refuse: string }).refuse, /a link, a junction or a file/);
    assert.match((await holdDir(path.join(tmp, 'none')) as { refuse: string }).refuse, /could not open it/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
