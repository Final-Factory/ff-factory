import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { LOWRUN, lowRunner } from '../server/lowRunTest.ts';
import { SHARED_TEMP } from '../server/tmpWriteFence.ts';
import { labelLow, lowTargets, type Exec } from './lowIntegrity.ts';
import { applyTempRootLock, remakeOwnTemp } from './tempRootLock.ts';

/**
 * w11505, for real on Windows (listed in .github/windows-tests.txt): the temp root labelled as the daemon labels it, a
 * program with a worker's token (LOWRUN) in it, and https from that program through Windows' own TLS.
 *
 * It needs a process that may set a label (a GitHub runner, a daemon); a Low worker cannot, and skips.
 */
const win = process.platform === 'win32';
const exec: Exec = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 120_000 }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      resolve({ code: err ? (typeof c === 'number' ? c : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });

// `kid` runs the same tries in a child program.
const PROBE = `const fs = require('fs'), path = require('path'); const [tmp, link, kid] = process.argv.slice(2); const did = {};
if (kid) { const r = require('child_process').spawnSync(process.execPath, [__filename, tmp, link], { encoding: 'utf8' }); process.stdout.write(r.stdout); process.exit(r.status); }
const tr = (k, f) => { try { f(); did[k] = 'ok'; } catch (e) { did[k] = e.code || String(e.message); } };
const own = path.join(tmp, 'ffa-own');
const put = (d) => { const f = path.join(d, 'x.txt'); fs.writeFileSync(f, 'x'); fs.unlinkSync(f); };
const rmDir = (d) => fs.rmdirSync(d, { maxRetries: 5, retryDelay: 50 });
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
tr('root file', () => put(tmp));
tr('root folder', () => { const d = path.join(tmp, 'ffa-new'); fs.mkdirSync(d); rmDir(d); });
tr('root junction', () => { const j = path.join(tmp, 'j'); for (let i = 0; ; i++) { try { fs.symlinkSync(own, j, 'junction'); break; } catch (e) { if (i >= 3 || e.code !== 'EPERM') throw e; fs.rmSync(j, { recursive: true, force: true, maxRetries: 5 }); wait(50); } } rmDir(j); });
tr('root rename', () => { fs.renameSync(own, own + 'x'); fs.renameSync(own + 'x', own); });
tr('root moved in', () => { fs.writeFileSync(path.join(own, 'm'), 'x'); try { fs.renameSync(path.join(own, 'm'), path.join(tmp, 'm')); fs.unlinkSync(path.join(tmp, 'm')); } finally { fs.rmSync(path.join(own, 'm'), { force: true }); } });
tr('root through a link', () => put(link));
tr('own', () => { put(own); fs.mkdirSync(path.join(own, 'd', 'e'), { recursive: true }); put(path.join(own, 'd', 'e')); });
for (const n of ${JSON.stringify(SHARED_TEMP)}) tr(n, () => put(path.join(tmp, n)));
process.stdout.write('DID' + JSON.stringify(did) + 'DID');`;

test("live Windows: under ownTemp on a worker's temp files go in its own folder only (w11505)", { skip: !win, timeout: 600_000 }, async (t: TestContext) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11505-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const medium = path.join(base, 'label');
  fs.mkdirSync(medium);
  if ((await exec('icacls', [medium, '/setintegritylevel', '(OI)(CI)medium'])).code !== 0) return t.skip('this process may not set a label (a Low worker)');
  const ffw = path.join(base, 'ffw');
  const tmp = path.join(ffw, 'tmp');
  for (const n of ['ffa-own', 'ffa-other', ...SHARED_TEMP]) fs.mkdirSync(path.join(tmp, n), { recursive: true });
  const link = path.join(tmp, 'ffa-own', 'out');
  fs.symlinkSync(tmp, link, 'junction');
  const lines: string[] = [];
  const say = (l: string) => lines.push(l);
  const label = () => labelLow(lowTargets({ root: ffw, appDir: path.join(ffw, 'daemon'), children: [{ name: 'tmp', dir: true }] }), exec, say);
  assert.ok(await label(), lines.join('\n'));

  const low = lowRunner(path.join(base, 'run'));
  const probe = path.join(base, 'probe.cjs');
  fs.writeFileSync(probe, PROBE);
  const tried = (kid = '') => {
    const r = low(`"${process.execPath}" "${probe}" "${tmp}" "${link}" ${kid}`);
    const m = /DID(.*)DID/.exec(r.out);
    assert.ok(m, `the Low program did not run: ${r.launch ?? r.out}`);
    return Object.entries(JSON.parse(m[1]!) as Record<string, string>);
  };
  for (const [k, v] of tried()) assert.equal(v, 'ok', `with the old label a worker can do all of it: ${k}`);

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
  const set = (mode: 'off' | 'warn' | 'on') => applyTempRootLock({ mode, tempRoot: tmp, exec, reach, log: say });
  assert.equal(await set('on'), true, lines.join('\n'));
  const closed = (kid = '') => {
    for (const [k, v] of tried(kid)) (k.startsWith('root') ? assert.match : assert.equal)(v, (k.startsWith('root') ? /^(EPERM|EACCES)$/ : 'ok') as never, `${kid} ${k}: ${v}`);
  };
  closed();
  closed('kid');
  // A daemon's next start labels the root's folders first (labelLow) and must leave the closed one closed.
  assert.ok(await label());
  closed();

  // A new worker's folder, and one its worker removed, which only the daemon can make again.
  const late = path.join(tmp, 'ffa-late');
  const wrote = () => (low(`echo x> "${path.join(late, 'w.txt')}"`), fs.existsSync(path.join(late, 'w.txt')));
  fs.mkdirSync(late);
  assert.ok(wrote());
  low(`rmdir /s /q "${late}"`);
  assert.equal(fs.existsSync(late), false);
  low(`mkdir "${late}"`);
  assert.equal(fs.existsSync(late), false);
  await remakeOwnTemp([late], say);
  assert.ok(wrote());

  // Not closed by this (docs/worker-fence.md "Own temp folder only"): all workers are one Windows user at one level.
  const theirs = path.join(tmp, 'ffa-other', 'w.txt');
  low(`echo x> "${theirs}"`);
  assert.ok(fs.existsSync(theirs), "documented limit: another worker's folder that is there already");

  await t.test('https through Windows TLS works for the worker', () => https(low));

  assert.equal(await set('off'), false);
  for (const [k, v] of tried()) assert.equal(v, 'ok', `off: the old label is back: ${k}`);
});

const SYS = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const SITE = 'https://github.com/Final-Factory/ff-factory.git';
const TLS: [string, string][] = [
  ['git', `git -c http.sslBackend=schannel -c credential.helper= ls-remote ${SITE} HEAD`],
  ['curl.exe', `"${path.join(SYS, 'curl.exe')}" -sS -m 60 -o NUL https://github.com/`],
  ['PowerShell', `"${path.join(SYS, 'WindowsPowerShell', 'v1.0', 'powershell.exe')}" -NoProfile -NonInteractive -Command $ErrorActionPreference='Stop'; [void](Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 https://github.com/robots.txt)`],
];

function https(low: ReturnType<typeof lowRunner>): void {
  for (const [name, line] of TLS) {
    let r = low(line);
    // The network may fail once; refused credentials fail every time.
    if (r.status !== 0) r = low(line);
    assert.equal(r.status, 0, `${name}: ${r.launch ?? r.out}`);
  }
}

test('live Windows: a token with a restricting SID loses https, so no fence may use one (w11505)', { skip: !win, timeout: 300_000 }, (t: TestContext) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w11505-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  // The token of the launcher this replaced: write-restricted, here to the user itself, Everyone and Users, so little is refused.
  const script = LOWRUN.replace('int nr, IntPtr rs,', 'int nr, SA[] rs,').replace(
    'Ok(CreateRestrictedToken(tok, 0x1 | 0x4, 1, dis, 0, IntPtr.Zero, 0, IntPtr.Zero, out rtok), "CreateRestrictedToken");',
    `string[] names = new string[] { System.Security.Principal.WindowsIdentity.GetCurrent().User.Value, "S-1-1-0", "S-1-5-32-545" };
    SA[] only = new SA[names.Length];
    for (int i = 0; i < names.Length; i++) { IntPtr s; Ok(ConvertStringSidToSidW(names[i], out s), "ConvertStringSidToSid"); only[i] = new SA { sid = s, attr = 0 }; }
    Ok(CreateRestrictedToken(tok, 0x1 | 0x8, 1, dis, 0, IntPtr.Zero, only.Length, only, out rtok), "CreateRestrictedToken");`,
  );
  assert.match(script, /only\.Length, only/);
  assert.match(script, /SA\[\] rs/);
  const probe = lowRunner(path.join(base, 'plain'))('echo ran');
  if (!/ran/.test(probe.out)) return t.skip(`no worker token here: ${probe.launch ?? probe.out}`);
  const run = lowRunner(path.join(base, 'run'), script);
  let r = run(TLS[1]![1]);
  // The network may fail before TLS starts.
  for (let i = 0; i < 2 && r.status !== 0 && !/SEC_E_NO_CREDENTIALS|0x8009030e/i.test(r.out); i++) r = run(TLS[1]![1]);
  assert.notEqual(r.status, 0, `Windows now gives such a token credentials: ${r.out}`);
  assert.match(r.out, /SEC_E_NO_CREDENTIALS|0x8009030e/i, r.launch ?? r.out);
});
