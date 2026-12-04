// w7121: a daemon folder whose app holds no code while app.old holds a good one is put right by the next updater
// (scripts/worker/codeHeal.ts). The restart is a stand-in here; on Windows the real rollback script runs, without its stop
// and start (this folder has no daemon). scripts/worker/test/link-e2e.ts breaks a real daemon's app on Windows, macOS and
// Linux and has the installer heal it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codeState, healable, healBrokenCode, type script } from './codeHeal.ts';

const scratch = (name: string) => fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), `w7121-${name}-`));

/** A code folder: daemon.ts and VERSION, or only some of it. */
function code(dir: string, o: { version?: string; daemon?: boolean } = {}) {
  fs.mkdirSync(path.join(dir, 'machine'), { recursive: true });
  if (o.version !== undefined) fs.writeFileSync(path.join(dir, 'machine', 'VERSION'), `${o.version}\n`);
  if (o.daemon !== false) fs.writeFileSync(path.join(dir, 'machine', 'daemon.ts'), '// the daemon\n');
}

test('w7121: good code is machine/daemon.ts with a VERSION; a heal is due only when app lacks it and app.old has it', () => {
  const F = scratch('state');
  assert.deepEqual(codeState(F, 'app'), { good: false });
  // The incident: app has no machine/ at all.
  fs.mkdirSync(path.join(F, 'app'));
  code(path.join(F, 'app.old'), { version: 'd99fd4a0000' });
  assert.deepEqual(codeState(F, 'app.old'), { version: 'd99fd4a0000', good: true });
  assert.equal(healable(F), 'd99fd4a0000');
  // A VERSION without daemon.ts, or a daemon.ts with an empty VERSION, is not good code either.
  code(path.join(F, 'app'), { version: '103ab31c000', daemon: false });
  assert.deepEqual(codeState(F, 'app'), { version: '103ab31c000', good: false });
  assert.equal(healable(F), 'd99fd4a0000');
  code(path.join(F, 'app'), { version: '' });
  assert.deepEqual(codeState(F, 'app'), { good: false });
  // app good: nothing to heal, whatever app.old is.
  code(path.join(F, 'app'), { version: '103ab31c000' });
  assert.equal(healable(F), undefined);
  // Neither good: nothing to put back.
  fs.rmSync(path.join(F, 'app', 'machine', 'daemon.ts'));
  fs.rmSync(path.join(F, 'app.old', 'machine', 'VERSION'));
  assert.equal(healable(F), undefined);
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121: the installer's heal on Linux and macOS: app.old put back, app kept as app.failed, the daemon restarted", async () => {
  for (const platform of ['linux', 'darwin'] as const) {
    const F = scratch(`heal-${platform}`);
    fs.mkdirSync(path.join(F, 'app'));
    fs.writeFileSync(path.join(F, 'app', 'half.txt'), 'what the broken swap left');
    code(path.join(F, 'app.old'), { version: 'd99fd4a0000' });
    const ran: string[] = [];
    const run = (async (what: string, p: NodeJS.Platform, text: string) => (ran.push(`${what} ${p} ${/launchctl/.test(text) ? 'launchctl' : /systemctl/.test(text) ? 'systemctl' : '?'}`), '')) as typeof script;
    const said: string[] = [];
    assert.equal(await healBrokenCode(F, 'ff-factory-daemon', (l) => said.push(l), { platform, run }), 'healed');
    assert.equal(fs.readFileSync(path.join(F, 'app', 'machine', 'VERSION'), 'utf8').trim(), 'd99fd4a0000');
    assert.ok(fs.existsSync(path.join(F, 'app.failed', 'half.txt')), 'the broken app is kept as app.failed');
    assert.ok(!fs.existsSync(path.join(F, 'app.old')));
    assert.deepEqual(ran, [`restarting the daemon ${platform} ${platform === 'linux' ? 'systemctl' : 'launchctl'}`]);
    assert.match(said[0] ?? '', /holds no code .* app\.old holds ff-factory d99fd4a0000: putting it back/);
    assert.match(said.at(-1) ?? '', /^Put back: ff-factory d99fd4a0000 is in app again\.$/);
    // Healed now: a second updater finds nothing to do.
    assert.equal(await healBrokenCode(F, 'ff-factory-daemon', () => undefined, { platform, run }), 'none');
    fs.rmSync(F, { recursive: true, force: true });
  }
});

test('w7121: a heal that cannot restart says so and never throws; the update goes on', async () => {
  const F = scratch('heal-fails');
  fs.mkdirSync(path.join(F, 'app'));
  code(path.join(F, 'app.old'), { version: 'd99fd4a0000' });
  const said: string[] = [];
  const run = (async () => {
    throw new Error('restarting the daemon failed (1): no user manager');
  }) as typeof script;
  assert.equal(await healBrokenCode(F, 'svc', (l) => said.push(l), { platform: 'linux', run }), 'failed');
  assert.match(said.at(-1) ?? '', /^WARNING: could not put app\.old back: restarting the daemon failed \(1\): no user manager$/);
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121: the installer's heal on Windows runs the link job's real rollback: app without machine/ or no app at all, the old supervisor back", { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, async () => {
  for (const broken of ['no machine folder', 'no app folder'] as const) {
    const F = scratch('heal-win');
    if (broken === 'no machine folder') fs.mkdirSync(path.join(F, 'app'));
    code(path.join(F, 'app.old'), { version: 'd99fd4a0000' });
    fs.writeFileSync(path.join(F, 'run-daemon.ps1'), "$node = 'D:\\ffw\\daemon\\node-v24.22.1\\node.exe'\n");
    fs.writeFileSync(path.join(F, 'run-daemon.ps1.old'), "$node = 'D:\\ffw\\daemon\\node-v24.21.0\\node.exe'\n");
    const ran: string[] = [];
    // The real script, but with no daemon to stop or task to start: this folder has neither.
    const run = (async (what: string, _p: NodeJS.Platform, text: string) => {
      ran.push(what);
      const s = text.replace('$null = Stop-FFDaemon\n', '').replace(/if \(Test-FFLoggedOn\) \{ Start-FFDaemon; 'started=True' \} else \{ 'started=False' \}/, "'started=test'");
      assert.notEqual(s, text);
      const file = path.join(F, 'rollback.ps1');
      fs.writeFileSync(file, s);
      return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
    }) as typeof script;
    const said: string[] = [];
    assert.equal(await healBrokenCode(F, 'FFW7121HealTest', (l) => said.push(l), { platform: 'win32', run }), 'healed', said.join('\n'));
    assert.deepEqual(ran, ['putting the old code back']);
    assert.equal(fs.readFileSync(path.join(F, 'app', 'machine', 'VERSION'), 'utf8').trim(), 'd99fd4a0000');
    assert.ok(fs.existsSync(path.join(F, 'app', 'machine', 'daemon.ts')));
    assert.equal(fs.existsSync(path.join(F, 'app.failed')), broken === 'no machine folder', broken);
    assert.match(fs.readFileSync(path.join(F, 'run-daemon.ps1'), 'utf8'), /node-v24\.21\.0/, "the old code's supervisor is back");
    assert.match(said.join('\n'), /supervisor=restored/);
    fs.rmSync(F, { recursive: true, force: true });
  }
});

test("w7121 review: the heal on Linux's code-link layout (w6434): app.old behind the link is put back, the link kept", { skip: process.platform === 'win32' && 'a real symlink: Node does not count a Windows junction as one (the layout is Linux only; CI runs this on Linux)' }, async () => {
  for (const withIsMain of [true, false]) {
    const F = scratch('heal-link');
    fs.mkdirSync(path.join(F, 'code', 'app'), { recursive: true });
    fs.writeFileSync(path.join(F, 'code', 'app', 'half.txt'), 'what the broken swap left');
    code(path.join(F, 'code', 'app.old'), { version: 'd99fd4a0000' });
    if (withIsMain) fs.writeFileSync(path.join(F, 'code', 'app.old', 'machine', 'isMain.ts'), '// w6443\n');
    fs.symlinkSync(path.join('code', 'app'), path.join(F, 'app'));
    assert.equal(healable(F), 'd99fd4a0000', 'app.old behind the link is seen');
    const run = (async () => '') as typeof script;
    assert.equal(await healBrokenCode(F, 'ff-factory-daemon', () => undefined, { platform: 'linux', run }), 'healed');
    assert.equal(fs.readFileSync(path.join(F, 'app', 'machine', 'VERSION'), 'utf8').trim(), 'd99fd4a0000');
    if (withIsMain) {
      assert.ok(fs.lstatSync(path.join(F, 'app')).isSymbolicLink(), 'the link stays');
      assert.ok(fs.existsSync(path.join(F, 'code', 'app.failed', 'half.txt')));
    } else {
      // Code from before w6434 cannot start behind the link: the old layout comes back (swapBackLinuxCode).
      assert.ok(!fs.lstatSync(path.join(F, 'app')).isSymbolicLink());
      assert.ok(fs.existsSync(path.join(F, 'app.failed', 'half.txt')));
    }
    fs.rmSync(F, { recursive: true, force: true });
  }
});

test('w7724: every Windows script the link job and the heal run fits on a command line: a long one goes by -File, not -EncodedCommand', async () => {
  const win = await import('../../server/machineDeployWin.ts');
  const { psArgs, MAX_ENCODED } = await import('./codeHeal.ts');
  const app = 'C:\Users\runneradmin\AppData\Local\FinalFactoryWorker\daemon\app';
  const scripts: [string, string][] = [
    ['rollbackScript', win.rollbackScript(app)],
    ['controlScript restart', win.controlScript('restart', app)],
    ['controlScript stop', win.controlScript('stop', app)],
    ['controlScript start', win.controlScript('start', app)],
    ['uninstallScript', win.uninstallScript(app)],
  ];
  for (const [name, text] of scripts) {
    const args = psArgs(text, () => 'C:\t\ff-script.ps1');
    const line = ['powershell.exe', ...args].join(' ').length;
    assert.ok(line < 32_767, `${name}: a ${line}-character command line, over Windows' 32,767 (spawn ENAMETOOLONG, the put-back on CI 2026-12-02)`);
  }
  assert.equal(psArgs('x'.repeat(100), () => 'f').at(-2), '-EncodedCommand', 'a short script still goes as -EncodedCommand');
  assert.deepEqual(psArgs('x'.repeat(Math.ceil((MAX_ENCODED * 3) / 8) + 10), () => 'f').slice(-2), ['-File', 'f'], 'a long one goes by -File');
});

test('w7724: a long script runs from a file, keeps its non-ASCII text and its exit code, and leaves no file behind', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, async () => {
  const { script: run, MAX_ENCODED } = await import('./codeHeal.ts');
  const pad = `# ${'é'.repeat(80)}\n`.repeat(Math.ceil(MAX_ENCODED / 160) + 10);
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(`ff-script-${process.pid}-`)));
  assert.equal((await run('a long script', 'win32', `${pad}$x = 'é'\n"ok $([int][char]$x)"`)).trim(), 'ok 233', 'é read as one character (the file carries its BOM)');
  await assert.rejects(run('a long failing script', 'win32', `${pad}Write-Output 'half'; exit 7`), /a long failing script failed \(7\): half/);
  await assert.rejects(run('a long throwing script', 'win32', `${pad}throw 'no good'`), /a long throwing script failed \(1\)/);
  assert.equal((await run('a short script', 'win32', "'short'")).trim(), 'short');
  const after = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(`ff-script-${process.pid}-`) && !before.has(f));
  assert.deepEqual(after, [], 'each file is deleted once its script ends');
});
