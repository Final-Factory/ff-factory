import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { labelLow, lowTargets, type Exec } from './lowIntegrity.ts';
import { applySandboxRootLock } from './sandboxRootLock.ts';
import { lowRunner } from '../server/lowRunTest.ts';

/**
 * w11589, for real on Windows (listed in .github/windows-tests.txt): the sandboxes root labelled as the daemon labels it, and
 * a program with a worker's token (LOWRUN) in it. With the old label the worker makes a file, a folder and a junction in the
 * root and in agent-work and renames a neighbour's folder; under "on" each is refused, while in a sandbox and a light folder
 * the daemon makes afterwards the worker still writes, commits, pushes and compiles; "off" gives the old label back.
 *
 * It needs a process that may set a label (a GitHub runner, a daemon); a Low worker cannot, and skips.
 */
const exec: Exec = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 120_000 }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      resolve({ code: err ? (typeof c === 'number' ? c : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });

const PROBE = `const fs = require('fs'), path = require('path'); const [root] = process.argv.slice(2); const did = {};
const tr = (k, f) => { try { f(); did[k] = 'ok'; } catch (e) { did[k] = e.code || String(e.message); } };
for (const [n, d, own] of [['root', root, 'slot1'], ['light', path.join(root, 'agent-work'), 'agent1']]) {
  tr(n + ' file', () => { fs.writeFileSync(path.join(d, 'planted.txt'), 'x'); fs.unlinkSync(path.join(d, 'planted.txt')); });
  tr(n + ' folder', () => { fs.mkdirSync(path.join(d, 'slot9')); fs.rmdirSync(path.join(d, 'slot9')); });
  tr(n + ' junction', () => { fs.symlinkSync(path.join(d, own), path.join(d, 'slot8'), 'junction'); fs.rmdirSync(path.join(d, 'slot8')); });
  tr(n + ' rename', () => { fs.renameSync(path.join(d, own), path.join(d, own + 'x')); fs.renameSync(path.join(d, own + 'x'), path.join(d, own)); });
}
process.stdout.write('DID' + JSON.stringify(did) + 'DID');`;

const KEYS = ['root', 'light'].flatMap((n) => ['file', 'folder', 'junction', 'rename'].map((a) => `${n} ${a}`));

test('live Windows: under sandboxRootLock on a worker makes nothing in the sandboxes root and still works in its own folder (w11589)', { skip: process.platform !== 'win32', timeout: 600_000 }, async (t: TestContext) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11589-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const medium = path.join(base, 'label');
  fs.mkdirSync(medium);
  if ((await exec('icacls', [medium, '/setintegritylevel', '(OI)(CI)medium'])).code !== 0) return t.skip('this process may not set a label (a Low worker)');
  const ffw = path.join(base, 'ffw');
  const root = path.join(ffw, 'sandboxes');
  for (const d of ['slot1', 'agent-work/agent1']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const lines: string[] = [];
  const say = (l: string) => lines.push(l);
  const label = () => labelLow(lowTargets({ root: ffw, appDir: path.join(ffw, 'daemon'), children: [{ name: 'sandboxes', dir: true }] }), exec, say);
  assert.ok(await label(), lines.join('\n'));

  const low = lowRunner(path.join(base, 'run'));
  const probe = path.join(base, 'probe.cjs');
  fs.writeFileSync(probe, PROBE);
  const tried = () => {
    const r = low(`"${process.execPath}" "${probe}" "${root}"`);
    const m = /DID(.*)DID/.exec(r.out);
    assert.ok(m, `the Low program did not run: ${r.launch ?? r.out}`);
    return JSON.parse(m[1]!) as Record<string, string>;
  };
  assert.deepEqual(tried(), Object.fromEntries(KEYS.map((k) => [k, 'ok'])), 'the hole: with the old label a worker can do all of it');

  // What a worker does in its own folder: it saves, commits, pushes and compiles.
  // It has its own Git Bash, as each worker session does (server/sessionGit.ts): git's local push starts sh, and at Low an sh of
  // the install this job already runs at Medium dies (NtCreateDirectoryObject 0xC0000022), whatever the root's label.
  // <git>/mingw64/libexec/git-core, or ucrt64 in newer installs.
  const arch = path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '..', '..');
  const gitTop = path.dirname(arch);
  const git = path.join(arch, 'bin', 'git.exe');
  const ownBin = path.join(base, 'git', 'usr', 'bin');
  fs.mkdirSync(ownBin, { recursive: true });
  for (const n of ['sh.exe', 'msys-2.0.dll']) fs.copyFileSync(path.join(gitTop, 'usr', 'bin', n), path.join(ownBin, n));
  const csc = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const works = (d: string) => {
    const own = path.join(root, d);
    fs.mkdirSync(path.join(own, 'temp'), { recursive: true });
    const cmd = [
      `set "MSYSTEM=${path.basename(arch).toUpperCase()}"`,
      `set "PATH=${ownBin};${path.dirname(git)};%PATH%"`,
      // Its own temp folder, as a worker has: csc writes there first and names the output file when that is refused.
      `set "TEMP=${path.join(own, 'temp')}"`,
      `set "TMP=${path.join(own, 'temp')}"`,
      `cd /d "${own}"`,
      `"${git}" init -q --bare origin.git`,
      `"${git}" init -q work`,
      'cd work',
      'echo class P { static void Main() { } }> p.cs',
      `"${git}" add p.cs`,
      `"${git}" -c user.name=t -c user.email=t@users.noreply.github.com commit -q -m one`,
      `"${git}" push -q ../origin.git HEAD:refs/heads/main`,
      `"${csc}" /nologo /out:p.exe p.cs`,
    ].join(' && ');
    const r = low(cmd);
    assert.equal(r.status, 0, `${d}: ${r.launch ?? r.out}`);
    assert.ok(fs.existsSync(path.join(own, 'work', 'p.exe')), 'compiled');
    assert.match(execFileSync(git, ['-c', 'safe.directory=*', '-C', path.join(own, 'origin.git'), 'log', '--format=%s', 'main'], { encoding: 'utf8' }), /^one/, 'pushed');
  };
  works('slot1'); // with the old label, so a failure under "on" is the lock's

  const reach = async (w: { closed: string[]; open: string[] }) => {
    for (const [dirs, want] of [[w.closed, false], [w.open, true]] as const)
      for (const d of dirs) {
        const f = path.join(d, 'reach.txt');
        low(`echo x> "${f}"`);
        const made = fs.existsSync(f);
        fs.rmSync(f, { force: true });
        if (made !== want) return { ok: false, why: `${d}: ${made ? 'written' : 'refused'}` };
      }
    return { ok: true };
  };
  const set = (mode: 'off' | 'warn' | 'on') => applySandboxRootLock({ mode, sandboxRoot: root, exec, reach, log: say });
  assert.equal(await set('on'), true, lines.join('\n'));
  const closed = tried();
  for (const k of KEYS) assert.match(closed[k]!, /^(EPERM|EACCES)$/, `${k}: ${closed[k]}`);
  // A daemon's next start labels the root's folders first (labelLow) and must leave the closed ones closed.
  assert.ok(await label());
  assert.match(tried()['root file']!, /^(EPERM|EACCES)$/);

  // What the daemon makes afterwards is still the worker's.
  for (const d of ['slot2', 'agent-work/agent2']) works(d);

  // Not closed by this: a folder's own label still lets a worker delete it (docs/worker-fence.md "The sandboxes root").
  fs.mkdirSync(path.join(root, 'slot3'));
  low(`rmdir "${path.join(root, 'slot3')}"`);
  assert.equal(fs.existsSync(path.join(root, 'slot3')), false, 'documented limit: delete goes by the child\'s own rights');
  // The daemon itself still renames and deletes there.
  fs.renameSync(path.join(root, 'slot2'), path.join(root, 'slot2.remake'));
  fs.rmSync(path.join(root, 'slot2.remake'), { recursive: true, force: true, maxRetries: 5 });

  assert.equal(await set('off'), false);
  assert.deepEqual(tried(), Object.fromEntries(KEYS.map((k) => [k, 'ok'])), 'off: the old label is back');
});
