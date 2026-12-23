import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cargoTargetRunners, runsFromDir } from './installLeftovers.ts';
import { editorBlocked, ownRecheck, planPlayerSlots, planWorktrees, procNaming } from './ownLeftovers.ts';

/**
 * w10397: the clean-up pass's process checks resolve paths off the daemon's event loop. LothDesktop's daemon stood still 25.7 s
 * (2026-12-23), almost all in realpath: these checks resolved one path again for every running process.
 */

const guard = { home: path.join(os.tmpdir(), 'nobody-w10397'), inUse: [], keep: [] };

function folder(t: { after: (f: () => void) => void }): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10397-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The synchronous native realpaths made while `f` runs. */
async function syncRealpaths(f: () => Promise<unknown>): Promise<number> {
  const was = fs.realpathSync.native;
  let n = 0;
  fs.realpathSync.native = ((...a: Parameters<typeof was>) => (n++, was(...a))) as typeof was;
  try {
    await f();
  } finally {
    fs.realpathSync.native = was;
  }
  return n;
}

test('w10397: no process check of a clean-up pass resolves a path on the event loop', async (t) => {
  const root = folder(t);
  const target = path.join(root, 'slot1', 'target');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.join(root, 'players', 'slot1', 'player'), { recursive: true });
  const cmds = Array.from({ length: 300 }, (_, i) => `/usr/bin/tool${i} --in /elsewhere/${i}`);
  const procs = cmds.map((cmd, i) => ({ pid: i + 10, ppid: 1, cmd }));
  const places = procs.map((p) => ({ pid: p.pid, exe: process.execPath, cwd: os.tmpdir() }));
  const clone = path.join(root, 'clone');
  fs.mkdirSync(clone);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: clone, stdio: 'pipe' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'a');
  git('worktree', 'add', '-q', path.join(root, 'wt'));
  const listed = async () => cmds;
  const n = await syncRealpaths(async () => {
    assert.equal(await runsFromDir(target, path.join(root, 'slot1'), procs, places), undefined);
    assert.deepEqual(await cargoTargetRunners(target, procs), []);
    assert.equal(await editorBlocked(target, guard, cmds), undefined);
    await planPlayerSlots({ roots: [path.join(root, 'players')], guard, host: 'h', alive: () => false, procs: cmds });
    await planWorktrees({ clones: [clone], sandboxes: [root + '-s'], busy: [root + '-b'], relax: [root], guard, procs: cmds, localWork: async () => false });
    const again = ownRecheck({ guard, busy: [root + '-b'], host: 'h', alive: () => false, procs: listed });
    await again({ path: path.join(root, 'wt'), rule: 'old-worktree', why: '' });
  });
  assert.equal(n, 0);
});

test('w10397: the checks still find a process by its command line, its program or its working folder, through a link too', { skip: process.platform === 'win32' && 'links need rights on Windows' }, async (t) => {
  const root = folder(t);
  const slot = path.join(root, 'slot1');
  const target = path.join(slot, 'target');
  const exe = path.join(target, 'debug', 't-1');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  const link = path.join(root, 'link');
  fs.symlinkSync(slot, link);
  const linked = path.join(link, 'target');
  const run = { pid: 7, ppid: 1, cmd: `${exe} --nocapture` };
  assert.match((await runsFromDir(linked, link, [run], []))!, /names it \(pid 7/);
  assert.deepEqual((await cargoTargetRunners(linked, [run])).map((p) => p.pid), [7]);
  assert.equal(await procNaming(['a b', run.cmd], linked), run.cmd);
  assert.equal(await procNaming([`${target}2/x`], target), undefined, 'a longer name is another folder');
  assert.match((await runsFromDir(target, slot, [], [{ pid: 8, exe: path.join(linked, 'debug', 't-1') } as never]))!, /a program runs from it \(pid 8/);
  assert.match((await runsFromDir(target, slot, [], [{ pid: 9, cwd: link } as never]))!, /works in it \(pid 9/);
});
