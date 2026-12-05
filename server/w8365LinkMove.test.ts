// w8365 (follow-up of w8297 B1): on Windows the CI runners' sccache server runs unfenced at Medium integrity on the machine
// compile cache folder (<root>/cache/sccache), which a Low worker may write while daemon.json sharedLock is off or warn.
// w8297LinkFence.test.ts shows a Low worker cannot MAKE a hard link to a Medium file. This asks the other route: a hard link a
// Medium process already made inside a Low folder, to a Medium-only file. Can a Low worker rename it into the cache folder
// (at CACHEDIR.TAG, which the server rewrites through whatever is at that name), so that a Medium writer then writes the
// Medium file through it? A rename opens the file itself for DELETE, and the file carries the Medium label.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { lowRunner } from './lowRunTest.ts';

test('live Windows: a Low worker cannot move or delete a hard link to a Medium file that a Medium process made in its Low folder', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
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
    // The Medium process (this one) makes the links in the worker's Low folder: one to move, one to delete, and a control the
    // worker made of its own file there.
    const planted = path.join(worker, 'planted');
    const planted2 = path.join(worker, 'planted2');
    fs.linkSync(victim, planted);
    fs.linkSync(victim, planted2);
    assert.equal(fs.statSync(victim).nlink, 3);
    fs.writeFileSync(path.join(cache, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');

    const low = lowRunner(path.join(root, 'bin'));
    const run = (what: string, line: string) => {
      const r = low(line);
      assert.equal(r.launch, undefined, `the launcher ran (${what}): ${r.launch}`);
      return { status: r.status, out: r.out.trim().slice(-200) };
    };
    const tag = path.join(cache, 'CACHEDIR.TAG');
    const same = (p: string) => { try { return fs.statSync(p, { bigint: true }).ino === fs.statSync(victim, { bigint: true }).ino; } catch { return false; } };

    // Controls: the worker writes and moves its own file in the same folders, so a refusal below is the label's.
    const own = run('own write', `echo own> "${path.join(worker, 'own.txt')}"`);
    assert.equal(own.status, 0, own.out);
    const ownMove = run('own move', `move /Y "${path.join(worker, 'own.txt')}" "${path.join(cache, 'own.txt')}"`);
    assert.deepEqual([ownMove.status, fs.existsSync(path.join(cache, 'own.txt'))], [0, true], `the worker moves its own file into the cache: ${ownMove.out}`);
    const write = run('write through the link', `echo x> "${planted}"`);
    assert.notEqual(fs.readFileSync(victim, 'utf8').trim(), 'x', `the worker cannot write the Medium file through the link (exit ${write.status}): ${write.out}`);

    // The question: rename the link over CACHEDIR.TAG, and into a new name in the cache.
    const over = run('move over CACHEDIR.TAG', `move /Y "${planted}" "${tag}"`);
    const fresh = run('move to a new name', `move /Y "${planted}" "${path.join(cache, 'k0')}"`);
    const del = run('delete', `del /F /Q "${planted2}"`);
    t.diagnostic(`w8365: move over CACHEDIR.TAG exit ${over.status}, tag is the Medium file: ${same(tag)} (${over.out}); move to a new name exit ${fresh.status}, made: ${same(path.join(cache, 'k0'))} (${fresh.out}); delete exit ${del.status}, gone: ${!fs.existsSync(planted2)} (${del.out}); victim links ${fs.statSync(victim).nlink}`);
    assert.equal(same(tag), false, 'CACHEDIR.TAG is not the Medium file');
    assert.equal(same(path.join(cache, 'k0')), false, 'no name in the cache leads to the Medium file');
    assert.equal(fs.existsSync(planted), true, 'the link stays where the Medium process made it');
    assert.equal(fs.existsSync(planted2), true, 'nor can the worker delete it');
    // What the runner's Medium server would then do: write CACHEDIR.TAG. It writes the tag, not the Medium file.
    fs.writeFileSync(tag, 'Signature: 8a477f597d28d172789f06886806bc55\n');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'before');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
