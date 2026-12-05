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
import os from 'node:os';
import { LINK_RULES, SANDBOX_EXEC, fencedArgv, seatbeltProfile, type WorkerFence } from './workerFence.ts';
import { FF_LANDLOCK, writeLockArgs } from '../machine/writeLock.ts';
import { lowRunner } from './lowRunTest.ts';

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
  // /tmp, outside the macOS temp and cache folders the fence grants; a fenced worker writes no /tmp, so its own temp
  // folder then (review w8297 round 9). One parent for both, so a link between them is never refused as cross-device.
  let base: string;
  try {
    base = fs.mkdtempSync(path.join('/tmp', prefix));
  } catch {
    base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
  base = fs.realpathSync(base);
  const root = path.join(base, 'root');
  const out = path.join(base, 'out');
  fs.mkdirSync(root);
  fs.mkdirSync(out);
  const work = path.join(root, 'cache', 'sccache');
  const ro = path.join(root, 'daemon');
  for (const d of [work, ro]) fs.mkdirSync(d, { recursive: true });
  const victim = path.join(out, 'victim');
  fs.writeFileSync(victim, 'precious\n');
  fs.writeFileSync(path.join(ro, 'ro-file'), 'ro\n');
  fs.writeFileSync(path.join(work, 'own'), 'own\n');
  const probe = path.join(root, 'probe.py');
  fs.writeFileSync(probe, PROBE);
  return { root, out, work, ro, victim, probe, done: () => fs.rmSync(base, { recursive: true, force: true }) };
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

// Windows: no fence on the runner. A Low worker cannot make the link (below), but can move in one a Medium process made
// (the last leg), a route left open on Windows as part of the runner port's risk accepted in w8219 (their words of 2026-12-04 and on w8290, recorded on w8297 on 2026-12-05). Measured before on LothDesktop; live here
// with a worker's token (lowRunTest.ts LOWRUN: the Low label, SeChangeNotify the only privilege). In a Low folder like the
// machine's compile cache, each link to a Medium file or folder is refused (a file symlink at CACHEDIR.TAG, a folder
// symlink and a junction at entry folders, a hard link at an entry); the same process still writes there and hard-links
// within it, and this Medium test process makes the same junction, so a refusal is the label's, not a broken run.
test('live Windows: a Low worker cannot make a symlink, junction or hard link to a Medium file or folder in a Low folder it writes (moving in one a Medium process made is reported, not asserted)', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8297-'));
  try {
    const medium = path.join(root, 'medium');
    const cache = path.join(root, 'cache');
    fs.mkdirSync(path.join(medium, 'dir'), { recursive: true });
    fs.mkdirSync(cache);
    const icacls = (dir: string, level: string) => spawnSync('icacls', [dir, '/setintegritylevel', `(OI)(CI)${level}`], { encoding: 'utf8', windowsHide: true });
    const m = icacls(medium, 'medium');
    if (m.status !== 0) {
      t.skip(`this process cannot set a Medium label: ${(m.stderr || m.stdout).trim().slice(-120)}`);
      return;
    }
    assert.equal(icacls(cache, 'low').status, 0, 'the cache folder labelled Low');
    const victim = path.join(medium, 'victim.txt');
    fs.writeFileSync(victim, 'before');
    fs.writeFileSync(path.join(cache, 'in.txt'), 'in');
    const low = lowRunner(path.join(root, 'bin'));
    const at = (n: string) => path.join(cache, n);
    const gone = (p: string) => { try { fs.lstatSync(p); return false; } catch { return true; } };
    const tryLow = (what: string, line: string, made: string) => {
      const r = low(line);
      assert.equal(r.launch, undefined, `the launcher ran (${what}): ${r.launch}`);
      return { status: r.status, made: !gone(made), out: r.out.trim().slice(-200) };
    };

    const w = tryLow('a write', `echo x> "${at('w.txt')}"`, at('w.txt'));
    assert.deepEqual([w.status, w.made], [0, true], `the Low process writes the cache folder: ${w.out}`);
    const hin = tryLow('a hard link inside', `mklink /H "${at('k1')}" "${at('in.txt')}"`, at('k1'));
    assert.deepEqual([hin.status, hin.made], [0, true], `a hard link inside the folder is made: ${hin.out}`);

    const plants: [string, string, string][] = [
      ['a file symlink at CACHEDIR.TAG', `mklink "${at('CACHEDIR.TAG')}" "${victim}"`, at('CACHEDIR.TAG')],
      ['a folder symlink at an entry folder', `mklink /D "${at('0')}" "${path.join(medium, 'dir')}"`, at('0')],
      ['a junction at an entry folder', `mklink /J "${at('1')}" "${path.join(medium, 'dir')}"`, at('1')],
      ['a hard link at an entry', `mklink /H "${at('k0')}" "${victim}"`, at('k0')],
    ];
    for (const [what, line, made] of plants) {
      const r = tryLow(what, line, made);
      assert.equal(r.made, false, `${what} was refused (exit ${r.status}): ${r.out}`);
      assert.notEqual(r.status, 0, `${what}: mklink failed`);
    }
    assert.equal(fs.readFileSync(victim, 'utf8'), 'before');
    assert.equal(fs.statSync(victim).nlink, 1, 'no second name for the Medium file');

    // Review w8297 S3: why the symlinks are refused. A symlink to a file inside the Low folder, which the label allows,
    // shows whether the token may make one at all (SeCreateSymbolicLinkPrivilege, or Developer Mode's unprivileged route);
    // the junction and the hard link need no privilege, so their refusals are the label's.
    const own = tryLow('a symlink inside', `mklink "${at('s1')}" "${at('in.txt')}"`, at('s1'));
    const priv = low('whoami /priv');
    const dev = spawnSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock', '/v', 'AllowDevelopmentWithoutDevLicense'], { encoding: 'utf8', windowsHide: true });
    const devOn = /AllowDevelopmentWithoutDevLicense\s+REG_DWORD\s+0x1\b/.test(dev.stdout ?? '');
    t.diagnostic(`w8297 S3: a Low symlink inside its own folder: ${own.made ? 'made' : 'refused'}; the Low token ${/SeCreateSymbolicLinkPrivilege/.test(priv.out) ? 'holds' : 'lacks'} SeCreateSymbolicLinkPrivilege; Developer Mode ${devOn ? 'on' : 'off'}`);

    // Control: the same junction from this Medium process is made, so the test can fail.
    const c = spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', at('2'), path.join(medium, 'dir')], { encoding: 'utf8', windowsHide: true });
    assert.equal(c.status, 0, `a Medium process makes the junction: ${c.stdout}${c.stderr}`);
    assert.equal(fs.lstatSync(at('2')).isSymbolicLink(), true);

    // Review w8297 round 5 B1: a link a Medium process made in a Low folder of a worker's (as the daemon makes a slot
    // home's projects junction, claudeHome.ts) is not the worker's to make, but may be its to move. Moved into the cache
    // folder, the runner's server (Medium, no fence on Windows) would write through it. The line below
    // reports whether a Low worker can move each: both were moved in CI on GitHub's Windows runner (left open as part of
    // the runner port's risk accepted in w8219, their words of 2026-12-04 and on w8290, recorded on w8297 on 2026-12-05; docs/ffu-sandboxes.md "The compile cache").
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    assert.equal(icacls(home, 'low').status, 0, 'the worker home labelled Low');
    const mj = path.join(home, 'store');
    const mh = path.join(home, 'h.txt');
    assert.equal(spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', mj, path.join(medium, 'dir')], { windowsHide: true }).status, 0, 'a Medium junction in the Low home');
    assert.equal(spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/H', mh, victim], { windowsHide: true }).status, 0, 'a Medium hard link in the Low home');
    const label = (p: string) => (spawnSync('icacls', [p], { encoding: 'utf8', windowsHide: true }).stdout ?? '').match(/Mandatory Label\\[^\r\n]*/g)?.join('; ') ?? 'none';
    const lj = label(mj);
    const lh = label(mh);
    const movJ = tryLow('moving the Medium junction', `move "${mj}" "${at('3')}"`, at('3'));
    const movH = tryLow('moving the Medium hard link', `move "${mh}" "${at('k3')}"`, at('k3'));
    t.diagnostic(`w8297 round 5 B1: a Low worker moving a Medium-made junction from its Low home into the cache: ${movJ.made ? 'MOVED' : 'refused'} (label ${lj}; ${movJ.out}); a Medium-made hard link to a Medium file: ${movH.made ? 'MOVED' : 'refused'} (label ${lh}; ${movH.out})`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
