// w7036: the protected elevated launch's plan, built on every OS (the launch itself runs in the Windows job:
// elevate.test.ts). No elevated step runs here.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { sha256Hex, type ElevatedStep } from './elevatedCheck.ts';
import { allowedNodeFlags, BOOTSTRAP, bootstrapText, ELEVATED_CODE, elevatedPlan, MAX_ELEVATED_LINE, psLiteral, readElevatedLogs, rewriteSteps, routeMode, sidFromWhoami, winQuote, type PlanInput } from './elevatedRoute.ts';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const W = 'D:\\work\\ffw\\daemon\\src';
const SID = 'S-1-5-21-3623811015-3361044348-30300820-1013';
const STEPS: ElevatedStep[] = [
  { kind: 'firewall', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `${W}\\scripts\\worker\\firewall.ps1`, '-Root', 'D:\\work\\ffw', '-Pairs', '6'] },
  { kind: 'dev-drive', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', `${W}\\scripts\\worker\\devdrive.ps1`, '-Action', 'status', '-Root', 'D:\\work'] },
  { kind: 'revoke-key', file: 'C:\\ProgramData\\ssh\\administrators_authorized_keys', blob: 'AAAAC3NzaC1lZDI1NTE5AAAAIJPzhFYZX4GtbGkBP2Fl8RqwkZaXjQ9fUWN9P+p+/OX3' },
];
// Each file's bytes are its own name, so each hash is checkable; the bootstrap is the real one.
const read = (f: string) => (f === BOOTSTRAP ? fs.readFileSync(BOOTSTRAP) : Buffer.from(`bytes of ${f}`));
const input = (o: Partial<PlanInput> = {}): PlanInput => ({ src: W, windowsDir: 'C:\\Windows', programFiles: 'C:\\Program Files', tag: '4242-abcd1234', tempDir: 'C:\\Users\\Loth\\AppData\\Local\\Temp', steps: STEPS, nodeExe: 'C:\\Program Files\\nodejs\\node.exe', execArgv: [], userSid: SID, root: 'D:\\work\\ffw', mode: 'warn', readFile: read, ...o });
const stub = (argLine: string) => Buffer.from(argLine.split(' -EncodedCommand ')[1], 'base64').toString('utf16le');
// The stub's compressed program, inflated as the stub does (raw deflate, UTF-8).
const program = (argLine: string) => zlib.inflateRawSync(Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(stub(argLine))![1], 'base64')).toString('utf8');

test('w7036: the protected plan starts System32 PowerShell with its whole program on the command line', () => {
  const p = elevatedPlan(input());
  assert.equal(p.exe, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.match(p.argLine, /^-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/);
  assert.ok(p.argLine.length < MAX_ELEVATED_LINE, `${p.argLine.length}`);
  assert.equal(p.dir, 'C:\\Program Files\\ffw-elevated\\4242-abcd1234');
  assert.deepEqual(p.logs, ['C:\\Program Files\\ffw-elevated\\4242-abcd1234\\elevated.log', 'C:\\Users\\Loth\\AppData\\Local\\Temp\\ff-worker-elevated-4242-abcd1234.log']);
  const text = program(p.argLine);
  // Its values, then the bootstrap's code with no comment line.
  assert.match(text, /^\$Tag = '4242-abcd1234'\n\$Dir = 'C:\\Program Files\\ffw-elevated\\4242-abcd1234'\n\$UserSid = 'S-1-5-21-/);
  assert.ok(!text.split('\n').some((l) => l.trim().startsWith('#')));
  assert.match(text, /\[IO\.Directory\]::CreateDirectory\(\$D0, \(New-AdminSecurity\)\)/);
  // The stub: it inflates that program, dot-sources it and exits with the code it sets.
  assert.match(stub(p.argLine), /^\$ErrorActionPreference='Stop';\$ffwExit=1;\$z=\[IO\.Compression\.DeflateStream\]::new\(.*\. \(\[scriptblock\]::Create\(\$t\)\);exit \$ffwExit$/);
  // node.exe and every code file, each with the hash of the bytes the caller read.
  assert.ok(text.includes(`@('node.exe','C:\\Program Files\\nodejs\\node.exe','${sha256Hex(read('C:\\Program Files\\nodejs\\node.exe'))}')`));
  for (const r of ELEVATED_CODE) {
    const src = path.win32.join(W, ...r.split('/'));
    assert.ok(text.includes(`@('${r.replace(/\//g, '\\')}','${src}','${sha256Hex(read(src))}')`), r);
  }
  // The steps the copy runs name the copies' scripts; the old route's file keeps the checkout's.
  const [prot, old] = p.writes;
  const steps = JSON.parse(prot.bytes.toString()) as ElevatedStep[];
  assert.equal((steps[0] as { args: string[] }).args[4], 'C:\\Program Files\\ffw-elevated\\4242-abcd1234\\scripts\\worker\\firewall.ps1');
  assert.equal((steps[1] as { args: string[] }).args[5], 'C:\\Program Files\\ffw-elevated\\4242-abcd1234\\scripts\\worker\\devdrive.ps1');
  assert.deepEqual(steps[2], STEPS[2]);
  assert.ok(text.includes(`$StepsSha = '${sha256Hex(prot.bytes)}'`));
  assert.deepEqual(JSON.parse(old.bytes.toString()), STEPS);
  assert.ok(text.includes(`--sha256 ${sha256Hex(old.bytes)} --log`), 'the fallback checks its own file by hash too');
  assert.match(text, /\$NodeArgs = '--root D:\\work\\ffw'/);
  assert.match(text, /\$Enforce = \$false/);
});

test('w7036: only type-stripping and warning flags reach the protected node; the rest are named and left out', () => {
  assert.deepEqual(allowedNodeFlags(['--experimental-strip-types', '--no-warnings', '--disable-warning=ExperimentalWarning', '--import', './x.ts', '--require=evil.js', '--inspect']), { flags: ['--experimental-strip-types', '--no-warnings', '--disable-warning=ExperimentalWarning'], dropped: ['--import', './x.ts', '--require=evil.js', '--inspect'] });
  const p = elevatedPlan(input({ execArgv: ['--no-warnings', '--require', 'C:\\Users\\Loth\\evil.js'] }));
  const text = program(p.argLine);
  assert.match(text, /\$NodeFlags = '--no-warnings'/);
  assert.equal(p.warnings.length, 2);
  assert.match(p.warnings[0], /node flag --require is not one the protected copy runs with/);
  assert.ok(text.includes('--warning'), 'the elevated log says so too');
  assert.ok(!/\$NodeFlags = '[^']*require/.test(text));
});

test('w7036: values are PowerShell literals: a quote is doubled, $ is not expanded, a control character is refused', () => {
  assert.equal(psLiteral("C:\\Users\\O'Brien\\$env:x"), "'C:\\Users\\O''Brien\\$env:x'");
  assert.throws(() => psLiteral('a\nb'), /control character/);
  assert.throws(() => psLiteral('a\u2019b'), /curly quote/);
  const p = elevatedPlan(input({ tempDir: "C:\\Users\\O'Brien\\AppData\\Local\\Temp" }));
  assert.ok(program(p.argLine).includes("$StepsSrc = 'C:\\Users\\O''Brien\\AppData\\Local\\Temp\\ff-worker-elevated-4242-abcd1234.protected.json'"));
  // One row stays a list of rows.
  assert.match(bootstrapText('# FFW-VALUES\nx', { Files: [['a', 'b', 'c']] }), /^\$Files = @\(,@\('a','b','c'\)\)/);
  assert.match(bootstrapText('# FFW-VALUES\nx', { Files: [['a'], ['b']] }), /^\$Files = @\(@\('a'\),@\('b'\)\)/);
});

test('w7036: arguments are quoted as CommandLineToArgvW reads them', () => {
  assert.equal(winQuote('plain'), 'plain');
  assert.equal(winQuote('C:\\Program Files\\x'), '"C:\\Program Files\\x"');
  assert.equal(winQuote('C:\\a b\\'), '"C:\\a b\\\\"');
  assert.equal(winQuote('say "hi"'), '"say \\"hi\\""');
  assert.equal(winQuote(''), '""');
});

test('w7036: the recovery FFW_ELEVATED_ROUTE=old is the launch before w7036, exactly', () => {
  assert.equal(routeMode('old'), 'old');
  assert.equal(routeMode('enforce'), 'enforce');
  // w7049: enforce is the default; only old and warn (the recoveries) turn it off.
  assert.equal(routeMode('warn'), 'warn');
  assert.equal(routeMode(undefined), 'enforce');
  assert.equal(routeMode(''), 'enforce');
  assert.equal(routeMode('anything'), 'enforce');
  const p = elevatedPlan(input({ mode: 'old', execArgv: ['--no-warnings'], hashWarn: true }));
  assert.equal(p.exe, 'C:\\Program Files\\nodejs\\node.exe');
  const file = 'C:\\Users\\Loth\\AppData\\Local\\Temp\\ff-worker-elevated-4242-abcd1234.json';
  assert.equal(p.argLine, `--no-warnings D:\\work\\ffw\\daemon\\src\\scripts\\worker\\worker.ts elevated --steps ${file} --sha256 ${sha256Hex(JSON.stringify(STEPS))} --log C:\\Users\\Loth\\AppData\\Local\\Temp\\ff-worker-elevated-4242-abcd1234.log --root D:\\work\\ffw --hash warn`);
  assert.deepEqual(p.writes.map((w) => w.file), [file]);
  assert.equal(p.dir, undefined);
  assert.match(p.warnings[0], /off by FFW_ELEVATED_ROUTE=old/);
});

test('w7036: no SID or a line too long: the old route with a WARNING (warn only), refused under enforce', () => {
  const noSid = elevatedPlan(input({ userSid: undefined }));
  assert.equal(noSid.dir, undefined);
  assert.match(noSid.warnings[0], /^WARNING: protected elevated launch \(w7036, warn only\): could not read this account's SID/);
  assert.throws(() => elevatedPlan(input({ userSid: 'not-a-sid', mode: 'enforce' })), /refused the elevated launch \(w7036, enforce: the default since w7049/);
  // Random, so the stub's compression cannot shrink it.
  const long = 'D:\\' + crypto.randomBytes(9000).toString('hex');
  const big = elevatedPlan(input({ root: long }));
  assert.equal(big.dir, undefined);
  assert.match(big.warnings[0], /command line would be \d+ characters/);
  assert.throws(() => elevatedPlan(input({ root: long, mode: 'enforce' })), /over 30000/);
});

test('w7036: the steps are moved only off the checkout\'s own scripts', () => {
  const other: ElevatedStep = { kind: 'firewall', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\elsewhere\\firewall.ps1'] };
  assert.deepEqual(rewriteSteps([other], W, 'C:\\Windows\\Temp\\d'), [other], 'another script stays as it was (and the elevated check names it)');
  const upper = { kind: 'dev-drive', args: ['-File', `${W.toUpperCase()}\\SCRIPTS\\WORKER\\DEVDRIVE.PS1`] } as ElevatedStep;
  assert.equal((rewriteSteps([upper], W, 'C:\\Windows\\Temp\\d')[0] as { args: string[] }).args[1], 'C:\\Windows\\Temp\\d\\scripts\\worker\\devdrive.ps1');
});

test('w7036: whoami /user /fo csv /nh gives the SID', () => {
  assert.equal(sidFromWhoami(`"lothdesktop\\loth","${SID}"\r\n`), SID);
  assert.equal(sidFromWhoami('"azuread\\ben","S-1-12-1-1-2-3-4"'), 'S-1-12-1-1-2-3-4');
  assert.equal(sidFromWhoami('ERROR: access denied'), undefined);
});

test('w7036: the code list is what the elevated half needs: every file exists, and elevatedRun.ts imports only from it', () => {
  for (const r of ELEVATED_CODE) assert.ok(fs.existsSync(path.join(SRC, r)), r);
  // Every module of the list reaches only node's own and the list (w7075 finding 5: static imports, re-exports, import()
  // and require, in either quote).
  for (const f of ELEVATED_CODE.filter((r) => r.endsWith('.ts'))) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf8');
    const specs = [...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s*(['"])([^'"]+)\1|\bimport\s*\(\s*(['"])([^'"]+)\3|\brequire\s*\(\s*(['"])([^'"]+)\5|^import\s*(['"])([^'"]+)\7/gm)].map((m) => m[2] ?? m[4] ?? m[6] ?? m[8]!);
    assert.ok(specs.length > 0 || !/\bimport\b/.test(text), `${f}: no import read`);
    for (const spec of specs) {
      if (spec.startsWith('node:')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
      assert.ok(ELEVATED_CODE.includes(target), `${f} imports ${spec}, which the protected copy would not have`);
    }
  }
  // The scripts the steps run reach only files in the list ($PSScriptRoot-relative).
  for (const f of ELEVATED_CODE.filter((r) => r.endsWith('.ps1'))) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const m of text.matchAll(/Join-Path \$PSScriptRoot '([^']+\.ps1)'/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1].replace(/\\/g, '/')));
      assert.ok(ELEVATED_CODE.includes(target), `${f} runs ${target}, which the protected copy would not have`);
    }
  }
});

test('w7048 finding 1: the plan fits the command line with a machine\'s long paths, with room to spare', () => {
  // A long checkout and node path, as on the GitHub runner (D:\\a\\ff-factory\\ff-factory) and deeper.
  const src = 'D:\\a\\ff-factory\\ff-factory\\some\\deeper\\checkout\\folder\\for\\the\\worker\\install';
  const steps = STEPS.map((s) => (s.kind === 'firewall' || s.kind === 'dev-drive' ? { ...s, args: s.args.map((a) => a.replace(W, src)) } : s));
  const p = elevatedPlan(input({ src, steps, nodeExe: 'C:\\hostedtoolcache\\windows\\node\\24.11.1\\x64\\node.exe', tempDir: 'C:\\Users\\runneradmin\\AppData\\Local\\Temp', execArgv: ['--experimental-strip-types', '--no-warnings', '--disable-warning=ExperimentalWarning'] }));
  assert.ok(p.dir, p.warnings.join('\n'));
  assert.ok(p.argLine.length < 20_000, `${p.argLine.length} characters`);
  // Uncompressed it would not fit: the size the w7048 review measured.
  const whole = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${Buffer.from(program(p.argLine), 'utf16le').toString('base64')}`;
  assert.ok(whole.length > p.argLine.length, `${whole.length} vs ${p.argLine.length}`);
});

test('w7048 finding 7: the caller shows every log that holds text, the protected one first, so an empty protected log cannot hide the old route\'s WARNING', () => {
  const files: Record<string, string> = { 'D\\elevated.log': '', 'T\\old.log': 'WARNING: protected elevated launch (w7036, warn only): x; ran the steps from the checkout instead\nremoved 1 line(s) from k\n' };
  const read = (f: string) => {
    if (!(f in files)) throw new Error('ENOENT');
    return files[f];
  };
  const fallback = readElevatedLogs(['D\\elevated.log', 'T\\old.log'], read);
  assert.ok(fallback.found);
  assert.match(fallback.text, /^WARNING: protected elevated launch \(w7036, warn only\)/);
  files['D\\elevated.log'] = 'removed 1 line(s) from k\n';
  delete files['T\\old.log'];
  assert.deepEqual(readElevatedLogs(['D\\elevated.log', 'T\\old.log'], read), { text: 'removed 1 line(s) from k', found: true });
  files['T\\old.log'] = 'second\n';
  assert.equal(readElevatedLogs(['D\\elevated.log', 'T\\old.log'], read).text, 'removed 1 line(s) from k\nsecond');
  assert.deepEqual(readElevatedLogs(['nope'], read), { text: '', found: false });
});

test('w7035: the field check mode (--check) reaches the elevated half on both routes, after the other flags', () => {
  // The old route (the recovery): on its node command line.
  const old = elevatedPlan(input({ mode: 'old', check: 'enforce' }));
  assert.ok(old.argLine.endsWith(' --root D:\\work\\ffw --check enforce'), old.argLine);
  assert.ok(elevatedPlan(input({ mode: 'old', check: 'warn', hashWarn: true })).argLine.endsWith(' --root D:\\work\\ffw --hash warn --check warn'));
  // The protected route: in the program's node arguments and in its fallback's.
  const text = program(elevatedPlan(input({ check: 'enforce' })).argLine);
  assert.match(text, /\$NodeArgs = '--root D:\\work\\ffw --check enforce'/);
  assert.match(text, /\$OldArgs = '[^']* --root D:\\work\\ffw --check enforce'/);
  // No check given (a caller from before w7035): no --check, so the elevated half warns that it only warns.
  assert.doesNotMatch(elevatedPlan(input({ mode: 'old' })).argLine, /--check/);
});
