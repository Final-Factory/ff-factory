import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { labelLow, lowTargets, type Exec } from './lowIntegrity.ts';
import { FfuSlotsAudit, applyFfuSlotsLock } from './ffuSlotsLock.ts';
import { runFfuSlotBrokered } from './ffuSlots.ts';
import { ROOT_AUDIT_SEND_MS } from './sandboxRootLock.ts';
import { lowRunner } from '../server/lowRunTest.ts';

/**
 * w11592, for real on Windows (listed in .github/windows-tests.txt): `ffu-sandboxes` labelled as the daemon labels it, a
 * program with a worker's token (LOWRUN) in it, and slots taken and released by the daemon's own run of the real slot code.
 * It needs a process that may set a label (a GitHub runner, a daemon); a Low worker cannot, and skips.
 */
const exec: Exec = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 120_000 }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      resolve({ code: err ? (typeof c === 'number' ? c : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });

const FFU_SLOTS_URL = pathToFileURL(path.join(import.meta.dirname, 'ffuSlots.ts')).href;
const PROBE = `import fs from 'node:fs'; import path from 'node:path'; import { slotsFolderClosed } from ${JSON.stringify(FFU_SLOTS_URL)};
const [root] = process.argv.slice(2); const d = path.join(root, 'ffu-sandboxes'); const did = {};
const tr = (k, f) => { try { f(); did[k] = 'ok'; } catch (e) { did[k] = e.code || String(e.message); } };
tr('file', () => { fs.writeFileSync(path.join(d, 'planted.txt'), 'x'); fs.unlinkSync(path.join(d, 'planted.txt')); });
tr('folder', () => { fs.mkdirSync(path.join(d, 'slot9')); fs.rmdirSync(path.join(d, 'slot9')); });
tr('junction', () => { fs.symlinkSync(path.join(d, 'slot1'), path.join(d, 'slot8'), 'junction'); fs.rmdirSync(path.join(d, 'slot8')); });
tr('rename', () => { fs.renameSync(path.join(d, 'slot1'), path.join(d, 'slot1x')); fs.renameSync(path.join(d, 'slot1x'), path.join(d, 'slot1')); });
did.closed = String(slotsFolderClosed(root));
process.stdout.write('DID' + JSON.stringify(did) + 'DID');`;
const KEYS = ['file', 'folder', 'junction', 'rename'];
const OPEN = { ...Object.fromEntries(KEYS.map((k) => [k, 'ok'])), closed: 'false' };

test('live Windows: under ffuSlotsLock on a worker makes nothing in ffu-sandboxes, and take, build, commit, push and release still work (w11592)', { skip: process.platform !== 'win32', timeout: 900_000 }, async (t: TestContext) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11592-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const medium = path.join(base, 'label');
  fs.mkdirSync(medium);
  if ((await exec('icacls', [medium, '/setintegritylevel', '(OI)(CI)medium'])).code !== 0) return t.skip('this process may not set a label (a Low worker)');
  const root = path.join(base, 'ffw');
  const slots = path.join(root, 'ffu-sandboxes');
  // As the daemon keeps it: both label Low, so the worker's push can write the origin beside the root too.
  for (const d of [path.join(slots, 'slot1'), path.join(root, 'cache')]) fs.mkdirSync(d, { recursive: true });
  const lines: string[] = [];
  const say = (l: string) => lines.push(l);
  const label = () => labelLow(lowTargets({ root, appDir: path.join(root, 'daemon'), children: ['ffu-sandboxes', 'cache'].map((name) => ({ name, dir: true })) }), exec, say);
  assert.ok(await label(), lines.join('\n'));
  const low = lowRunner(path.join(base, 'run'));
  const probe = path.join(base, 'probe.mjs');
  fs.writeFileSync(probe, PROBE);
  const tried = () => {
    const r = low(`"${process.execPath}" "${probe}" "${root}"`);
    const m = /DID(.*)DID/.exec(r.out);
    assert.ok(m, `the Low program did not run: ${r.launch ?? r.out}`);
    return JSON.parse(m[1]!) as Record<string, string>;
  };

  // The audit's real watch, while the worker makes names and removes them.
  let now = Date.now();
  const sent: string[] = [];
  const audit = new FfuSlotsAudit({ mode: () => 'warn', lease: () => true, root, log: () => {}, send: (s) => sent.push(s), now: () => now });
  t.after(() => audit.close());
  await audit.look();
  assert.deepEqual(tried(), OPEN, 'the hole: with the old label a worker can do all of it');
  for (let i = 0; i < 100 && !sent.at(-1)!.includes('planted.txt'); i++) {
    await new Promise((r) => setTimeout(r, 100));
    now += ROOT_AUDIT_SEND_MS;
    await audit.look();
  }
  assert.match(sent.at(-1)!, /new name\(s\) no daemon makes \(.*"planted\.txt"/, sent.join('\n'));
  audit.close();
  fs.rmSync(path.join(slots, 'slot1'), { recursive: true });

  // An ffu repo, and the daemon's run of the real take and release on it.
  const git = (args: string[], cwd?: string) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const src = path.join(base, 'src');
  git(['init', '-q', '-b', 'main', src]);
  fs.writeFileSync(path.join(src, 'Cargo.toml'), '[workspace]\n');
  git(['add', '.'], src);
  git(['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', 'commit', '-qm', 'one'], src);
  const remote = path.join(root, 'cache', 'origin.git');
  git(['clone', '-q', '--bare', src, remote]);
  const script = path.join(base, 'slot-run.mjs');
  fs.writeFileSync(
    script,
    `globalThis.ffTestLocalRemotes = true;
const m = await import(${JSON.stringify(FFU_SLOTS_URL)});
const d = { ...m.realFfuSlotDeps(), freeGB: () => 100 }; // the runner has under the 40 GB a new slot asks for
if (process.argv[2] === 'take') process.stdout.write(m.envLines(d.root, m.takeSlot(d, { remote: ${JSON.stringify(remote)}, branch: 'feat' }), d.cargoHome));
else process.stderr.write('released ' + m.releaseSlot(d).join());
`,
  );
  const run = (cmd: string) => runFfuSlotBrokered({ root, factsFile: path.join(base, 'facts.json'), max: 2, session: 'aaaa1111', argv: [cmd], script });

  const arch = path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '..', '..');
  const gitExe = path.join(arch, 'bin', 'git.exe');
  // The worker's own Git Bash, as in sandboxRootLockWin.test.ts: at Low the sh of the install this job runs dies.
  const ownBin = path.join(base, 'git', 'usr', 'bin');
  fs.cpSync(path.join(path.dirname(arch), 'usr', 'bin'), ownBin, { recursive: true });
  const csc = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  let n = 0;
  const works = async () => {
    const took = await run('take');
    assert.equal(took.code, 0, took.say);
    const slot = path.join(slots, took.slot!);
    const temp = path.join(slot, 'temp');
    fs.mkdirSync(temp, { recursive: true });
    const name = `change ${++n}`;
    const r = low(
      [
        `set "MSYSTEM=${path.basename(arch).toUpperCase()}"`,
        `set "PATH=${ownBin};${path.dirname(gitExe)};%PATH%"`,
        `set "TEMP=${temp}"`,
        `set "TMP=${temp}"`,
        'set "FF_SESSION_ID=aaaa1111"',
        `cd /d "${path.join(slot, 'ffu')}"`,
        '(if not exist ..\\target mkdir ..\\target)',
        `echo class P${n} { static void Main() { } }> p.cs`,
        `"${csc}" /nologo /out:..\\target\\p.exe p.cs`,
        `"${gitExe}" add p.cs`,
        `"${gitExe}" -c user.name=t -c user.email=t@users.noreply.github.com commit -q -m "${name}"`,
        `"${gitExe}" push -q origin HEAD:refs/heads/feat`,
      ].join(' && '),
    );
    assert.equal(r.status, 0, `${took.slot}: ${r.launch ?? r.out}`);
    assert.ok(fs.existsSync(path.join(slot, 'target', 'p.exe')), 'compiled');
    assert.match(git(['-c', 'safe.directory=*', '-C', remote, 'log', '--format=%s', 'feat']), new RegExp(`^${name}`), 'pushed');
    const rel = await run('release');
    assert.equal(rel.code, 0, rel.say);
    assert.match(rel.say, new RegExp(`released ${took.slot}`));
    return took.slot;
  };
  assert.equal(await works(), 'slot1'); // with the old label, so a failure under "on" is the lock's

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
  const set = (mode: 'off' | 'warn' | 'on') => applyFfuSlotsLock({ mode, root, exec, reach, log: say });
  const refused = (did: Record<string, string>) => {
    for (const k of KEYS) assert.match(did[k]!, /^(EPERM|EACCES)$/, `${k}: ${did[k]}`);
    assert.equal(did.closed, 'true', 'ffu-slot sees it is closed, so it waits for the daemon');
  };
  assert.equal(await set('on'), true, lines.join('\n'));
  refused(tried());
  // A daemon's next start labels the root's folders first and must leave the closed one closed.
  assert.ok(await label());
  refused(tried());
  await works(); // the slot from before the lock

  // A slot, a shared clone and a table the daemon makes under the lock are the worker's to build in as well.
  for (const f of ['slot1', 'repo', 'slots.json']) fs.rmSync(path.join(slots, f), { recursive: true, force: true, maxRetries: 5 });
  await works();
  const gate = low(`echo x> "${path.join(slots, 'build-gate', 'claims', 'x.txt')}"`);
  assert.equal(gate.status, 0, `the build gate a build writes: ${gate.launch ?? gate.out}`);

  assert.equal(await set('off'), false);
  assert.deepEqual(tried(), OPEN, 'off: the old label is back');
});
