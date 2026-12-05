// w8297: a fenced worker cannot hard-link a file from outside the folders it writes into one it writes. A hard link is the
// same file, so a process that writes the link's path (the CI runners' sccache server on the machine's compile cache folder,
// rewriting CACHEDIR.TAG; ci-actions' rust-cache.sh runs it in a path fence of its own) would write that file. macOS:
// Seatbelt checks file-link on the source, which `(allow default)` allowed everywhere, so the worker profile refuses every
// link and gives it back where writes are (workerFence.ts LINK_RULES). Linux: Landlock refuses a link across folders that
// are not both granted (LANDLOCK_ACCESS_FS_REFER, every ABI). Windows: a Low-integrity worker cannot make a hard link to a
// file it cannot write (measured on LothDesktop: docs/ffu-sandboxes.md "The compile cache").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LINK_RULES, SANDBOX_EXEC, fencedArgv, seatbeltProfile, type WorkerFence } from './workerFence.ts';
import { FF_LANDLOCK, writeLockArgs } from '../machine/writeLock.ts';

const F: WorkerFence = { kind: 'seatbelt', root: '/Users/p/ffw', home: '/Users/p', darwinTemp: '/private/var/folders/xx/T', darwinCache: '/private/var/folders/xx/C' };

test('the worker profile refuses every hard link, then gives it back with each write it allows and takes it away with each it denies', () => {
  const p = seatbeltProfile(F, { projects: '/Users/p/ffw/claude/projects', sid: 's1' });
  const at = (s: string) => {
    const i = p.indexOf(s);
    assert.ok(i >= 0, `missing: ${s}`);
    return i;
  };
  assert.ok(at('(deny file-write*)') < at(LINK_RULES[1]!), 'the link deny comes with the write deny');
  assert.ok(at(LINK_RULES[1]!) < at('(allow file-link file-write*\n'), 'then the root\'s open folders');
  assert.ok(p.includes('(allow file-link file-write* (subpath "/private/var/folders/xx/T") (subpath "/private/var/folders/xx/C"))'), 'the Darwin temp and cache');
  assert.ok(p.includes('(deny file-link file-write* (subpath "/Users/p/ffw/claude/projects"))'), 'other conversations\' transcripts');
  assert.ok(at('(deny file-link file-write*\n') > at('(allow file-link file-write*\n'), 'the read-only folders last (later rules win)');
  // every allow and deny of writes in the profile carries file-link, but the device nodes (no file there to link)
  const writes = p.split('\n').filter((l) => /^\((allow|deny) [a-z* -]*file-write\*/.test(l) && !l.includes('/dev/null'));
  assert.ok(writes.length >= 6);
  for (const l of writes.filter((x) => x !== '(deny file-write*)')) assert.match(l, /file-link/, l);
});

// The kernel's verdict needs a sandbox it can apply: not inside a fenced worker (sandbox-exec cannot nest). CI's macOS runner.
const nested = process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC) && spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status !== 0;
const PROBE = `import os, sys
kind, a, b = sys.argv[1:4]
try:
    if kind == 'link':
        os.link(a, b)
    elif kind == 'symlink':
        os.symlink(a, b)
    print('ok')
except OSError as e:
    print('refused' if e.errno in (1, 13, 18) else 'error %d' % e.errno)
`;

/** A root with a folder workers write and one they may only read, and a file outside the root (the home folder's stand-in). */
function layout(prefix: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', prefix)));
  const out = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', `${prefix}out-`)));
  const work = path.join(root, 'cache', 'sccache');
  const ro = path.join(root, 'daemon');
  for (const d of [work, ro]) fs.mkdirSync(d, { recursive: true });
  const victim = path.join(out, 'victim');
  fs.writeFileSync(victim, 'precious\n');
  fs.writeFileSync(path.join(ro, 'ro-file'), 'ro\n');
  fs.writeFileSync(path.join(work, 'own'), 'own\n');
  const probe = path.join(root, 'probe.py');
  fs.writeFileSync(probe, PROBE);
  return { root, out, work, ro, victim, probe, done: () => [root, out].forEach((d) => fs.rmSync(d, { recursive: true, force: true })) };
}

async function verdicts(argv: (probeArgs: string[]) => string[], l: ReturnType<typeof layout>) {
  const run = (...args: string[]) =>
    new Promise<string>((res) => {
      const [c, ...a] = argv(args);
      let o = '';
      const p = spawn(c!, a, { stdio: ['ignore', 'pipe', 'inherit'], timeout: 20_000 });
      p.stdout.on('data', (d) => (o += d));
      p.on('close', () => res(o.trim()));
    });
  return {
    outside: await run('link', l.victim, path.join(l.work, 'CACHEDIR.TAG')),
    readOnly: await run('link', path.join(l.ro, 'ro-file'), path.join(l.work, 'k0')),
    inside: await run('link', path.join(l.work, 'own'), path.join(l.work, 'own2')),
    symlink: await run('symlink', l.victim, path.join(l.work, 'sym')),
  };
}

test('live macOS: the worker fence refuses a hard link to a file outside, or in a read-only folder of the root, into a folder it writes; one inside it is made', { skip: (process.platform !== 'darwin' && 'needs macOS') || (nested && 'already inside a sandbox (a fenced worker): sandbox-exec cannot nest') }, async () => {
  const l = layout('w8297-');
  try {
    const fence: WorkerFence = { kind: 'seatbelt', root: l.root, home: l.out, darwinTemp: path.join(l.root, 'no-t'), darwinCache: path.join(l.root, 'no-c') };
    const v = await verdicts((args) => fencedArgv(fence, '/usr/bin/python3', ['-I', l.probe, ...args]), l);
    assert.equal(v.outside, 'refused', 'a hard link to a file outside the root');
    assert.equal(v.readOnly, 'refused', 'a hard link to a file in a read-only folder of the root');
    assert.equal(v.inside, 'ok', 'a hard link inside a folder it writes');
    // A symlink leads by path, which the runner's own fence (rust-cache.sh) checks where it leads: not this fence's to refuse.
    assert.equal(v.symlink, 'ok', 'a symlink is still made');
    assert.equal(fs.readFileSync(l.victim, 'utf8'), 'precious\n');
    assert.equal(fs.statSync(l.victim).nlink, 1, 'no second name for the file outside');
  } finally {
    l.done();
  }
});

const landlockAbi = process.platform === 'linux' ? Number(spawnSync('python3', [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout?.trim()) || 0 : 0;
test('live Linux: the worker lock refuses a hard link to a file outside, or in a read-only folder of the root, into a folder it writes; one inside it is made', { skip: (process.platform !== 'linux' && 'needs Linux') || (!landlockAbi && 'no Landlock here') }, async () => {
  const l = layout('w8297-');
  try {
    const v = await verdicts((args) => ['python3', FF_LANDLOCK, ...writeLockArgs({ root: l.root }), '--', 'python3', '-I', l.probe, ...args], l);
    assert.equal(v.outside, 'refused', 'a hard link to a file outside the root');
    assert.equal(v.readOnly, 'refused', 'a hard link to a file in a read-only folder of the root');
    assert.equal(v.inside, 'ok', 'a hard link inside a folder it writes');
    assert.equal(fs.statSync(l.victim).nlink, 1, 'no second name for the file outside');
  } finally {
    l.done();
  }
});
