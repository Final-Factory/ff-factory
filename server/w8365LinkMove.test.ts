// w8365 (follow-up of w8297 B1): on Windows the CI runners' sccache server runs unfenced at Medium integrity on the machine
// compile cache folder (<root>/cache/sccache), which a Low worker may write while daemon.json sharedLock is off or warn.
// w8297LinkFence.test.ts shows a Low worker cannot MAKE a hard link to a Medium file. This asks the other route: a hard link a
// Medium process already made inside a Low folder, to a Medium-only file. Can a Low worker rename it into the cache folder
// (at CACHEDIR.TAG, which the server rewrites through whatever is at that name), so that a Medium writer then writes the
// Medium file through it? Measured on GitHub's Windows runner (run 47485077325): yes. A rename or delete needs DELETE on the
// file OR FILE_DELETE_CHILD on its folder, and the Low folder grants the second, so the file's Medium label does not stop it.
// This test pins that fact, which is why the daemon makes no hard link into a folder a worker may write (w8365).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { lowRunner } from './lowRunTest.ts';

test('live Windows: a Low worker CAN move or delete a hard link to a Medium file that a Medium process made in its Low folder', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8365-'));
  try {
    const medium = path.join(root, 'medium');
    const worker = path.join(root, 'worker');
    const cache = path.join(root, 'cache', 'sccache');
    for (const d of [medium, worker, cache]) fs.mkdirSync(d, { recursive: true });
    const icacls = (p: string, level: string) => spawnSync('icacls', [p, '/setintegritylevel', `(OI)(CI)${level}`], { encoding: 'utf8', windowsHide: true });
    const m = icacls(medium, 'medium');
    if (m.status !== 0) {
      t.skip(`this process cannot set a Medium label: ${(m.stderr || m.stdout).trim().slice(-120)}`);
      return;
    }
    for (const d of [worker, path.join(root, 'cache')]) assert.equal(icacls(d, 'low').status, 0, `${d} labelled Low`);
    const victim = path.join(medium, 'victim.txt');
    fs.writeFileSync(victim, 'before');
    const label = spawnSync('icacls', [victim], { encoding: 'utf8', windowsHide: true }).stdout ?? '';
    assert.match(label, /Mandatory Label\\Medium Mandatory Level/, `the victim carries the Medium label: ${label}`);
    // The Medium process (this one) makes three links in the worker's Low folder: one to move over CACHEDIR.TAG, one to move
    // to a new name, one to delete.
    const [p1, p2, p3] = ['planted1', 'planted2', 'planted3'].map((n) => path.join(worker, n));
    for (const p of [p1, p2, p3]) fs.linkSync(victim, p);
    assert.equal(fs.statSync(victim).nlink, 4);
    const tag = path.join(cache, 'CACHEDIR.TAG');
    fs.writeFileSync(tag, 'Signature: 8a477f597d28d172789f06886806bc55\n');

    const low = lowRunner(path.join(root, 'bin'));
    const run = (what: string, line: string) => {
      const r = low(line);
      assert.equal(r.launch, undefined, `the launcher ran (${what}): ${r.launch}`);
      return { status: r.status, out: r.out.trim().slice(-200) };
    };
    const same = (p: string) => {
      try {
        return fs.statSync(p, { bigint: true }).ino === fs.statSync(victim, { bigint: true }).ino;
      } catch {
        return false;
      }
    };

    // Control: the label holds for writes. The worker cannot write the Medium file through a link.
    const write = run('write through the link', `echo x> "${p1}"`);
    assert.notEqual(fs.readFileSync(victim, 'utf8').trim(), 'x', `the worker cannot write the Medium file through the link (exit ${write.status}): ${write.out}`);

    // The gain: it moves the link over CACHEDIR.TAG and to a new name, and deletes the third.
    const over = run('move over CACHEDIR.TAG', `move /Y "${p1}" "${tag}"`);
    const fresh = run('move to a new name', `move /Y "${p2}" "${path.join(cache, 'k0')}"`);
    const del = run('delete', `del /F /Q "${p3}"`);
    t.diagnostic(`w8365: move over CACHEDIR.TAG exit ${over.status} (${over.out}); move to a new name exit ${fresh.status} (${fresh.out}); delete exit ${del.status} (${del.out}); victim links ${fs.statSync(victim).nlink}`);
    assert.equal(same(tag), true, `CACHEDIR.TAG is now the Medium file: ${over.out}`);
    assert.equal(same(path.join(cache, 'k0')), true, `a new name in the cache leads to the Medium file: ${fresh.out}`);
    assert.equal(fs.existsSync(p3), false, `the worker deleted a name the Medium process made: ${del.out}`);
    // What the runner's Medium server then does: write CACHEDIR.TAG by name. It writes the Medium file.
    fs.writeFileSync(tag, 'Signature: 8a477f597d28d172789f06886806bc55\n');
    assert.match(fs.readFileSync(victim, 'utf8'), /^Signature:/, 'a Medium write by name to CACHEDIR.TAG lands in the Medium file');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// linkSame (server/fsLink.ts): the daemon's links in folders a worker writes check that the new name is the file they meant.
test('linkSame: a source swapped for a symbolic link leaves no second name for the file it leads to', async (t) => {
  const { linkSame } = await import('./fsLink.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8365-ls-'));
  try {
    const victim = path.join(root, 'victim');
    fs.writeFileSync(victim, 'protected');
    const own = path.join(root, 'own');
    fs.writeFileSync(own, 'mine');
    const want = fs.lstatSync(own, { bigint: true });
    // The plain case: the link is the file.
    assert.equal(linkSame(own, path.join(root, 'ok'), want), true);
    assert.equal(fs.lstatSync(path.join(root, 'ok'), { bigint: true }).ino, want.ino);
    // The race: `own` is now a symbolic link to the victim. macOS link() follows it; Linux and Windows link the symlink.
    fs.unlinkSync(own);
    try {
      fs.symlinkSync(victim, own);
    } catch (e) {
      t.skip(`no symbolic link here: ${(e as Error).message}`);
      return;
    }
    const dst = path.join(root, 'dst');
    assert.equal(linkSame(own, dst, want), false);
    assert.equal(fs.existsSync(dst) && fs.lstatSync(dst).isFile() && fs.lstatSync(dst).ino === fs.lstatSync(victim).ino, false, 'no name of the victim is left at dst');
    assert.equal(fs.statSync(victim).nlink, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('linkSame: a file of one name another process put at dst after the link is left alone', async (t) => {
  const { linkSame } = await import('./fsLink.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8365-ls2-'));
  const real = fs.linkSync;
  try {
    const own = path.join(root, 'own');
    fs.writeFileSync(own, 'mine');
    const want = fs.lstatSync(own, { bigint: true });
    const dst = path.join(root, 'lock');
    t.mock.method(fs, 'linkSync', (a: fs.PathLike, b: fs.PathLike) => {
      real(a, b);
      fs.rmSync(b);
      fs.writeFileSync(b, 'the new holder');
    });
    assert.equal(linkSame(own, dst, want), false);
    assert.equal(fs.readFileSync(dst, 'utf8'), 'the new holder');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
