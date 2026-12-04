// w8016 (lothsahn: "When power shell commands ended for LothLaptop the window closed automatically"): the worker installer
// leaves a person's PowerShell window open, still exits with its code for every program that runs it, and writes its whole
// output, with no credential in it, to <root>/logs/install-*.log. Each run here uses a fake root and a stand-in worker.ts
// that prints on both streams and exits 5: nothing is installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { powershell } from '../../server/testPowershell.ts';

const PS1 = path.join(import.meta.dirname, 'install.ps1');
const SH = path.join(import.meta.dirname, 'install.sh');
const SECRET = `ffm_abcdef${'S'.repeat(16)}`; // built at run time: gitleaks reads a literal as a key (w8038)

/** A fake root (an install's record only) and a source holding a stand-in worker.ts (and tools.sh for install.sh). */
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffinstlog-'));
  const root = path.join(dir, 'root');
  const worker = path.join(dir, 'src', 'scripts', 'worker');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(worker, { recursive: true });
  fs.writeFileSync(path.join(root, 'root.json'), '{}');
  fs.writeFileSync(path.join(worker, 'worker.ts'), `console.log('stub: ' + process.argv.slice(2).join(' '));\nconsole.error('stub: on stderr ${SECRET}');\nprocess.exitCode = 5;\n`);
  fs.writeFileSync(path.join(worker, 'tools.sh'), `ff_tools() { FF_NODE=${JSON.stringify(process.execPath)}; }\n`);
  return { dir, root, src: path.join(dir, 'src'), temp: path.join(dir, 'temp') };
}

function logs(root: string) {
  const d = path.join(root, 'logs');
  return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => /^install-\d{8}-\d{6}-[0-9a-f]{6}\.log$/.test(n)).map((n) => fs.readFileSync(path.join(d, n), 'utf8')) : [];
}

function checkLog(root: string, out: string) {
  const all = logs(root);
  assert.equal(all.length, 1, `one log in <root>/logs\n${out}`);
  const log = all[0]!;
  assert.match(log, /stub: update/, 'worker.ts stdout is in the log');
  assert.match(log, /stub: on stderr ffm_\(hidden\)/, 'its stderr too, the token hidden');
  assert.ok(!log.includes(SECRET), 'no credential in the log');
  assert.match(out, /This run's full output \(no secrets in it\): .*install-\d{8}-\d{6}-[0-9a-f]{6}\.log/);
}

const endMode = String.raw`
param([string]$Json)
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:FF_PS1, [ref]$null, [ref]$null)
$fn = $ast.Find({ param($a) $a -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq 'Get-EndMode' }, $true)
Invoke-Expression $fn.Extent.Text
foreach ($c in (ConvertFrom-Json $Json)) { Get-EndMode ([string[]]@($c.a | Where-Object { $_ -ne $null })) ([bool]$c.f) ([bool]$c.r) }
`;

test('w8016: Get-EndMode exits for every program that runs the installer, and returns only at a person\'s prompt', { skip: powershell ? false : 'no PowerShell' }, () => {
  const host = 'powershell.exe';
  const cases: [string[], boolean, boolean, 'exit' | 'return'][] = [
    [[host], false, false, 'return'], // a person's window, the scriptblock typed at its prompt
    [[host, '-NoLogo'], false, false, 'return'],
    [[host, '-ExecutionPolicy', 'Bypass'], false, false, 'return'],
    [[host, '-NoExit', '-Command', 'x'], false, false, 'return'],
    [[host, '-noe', '-c', 'x'], false, false, 'return'],
    [[host, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', '& ([scriptblock]::Create((irm x))) -Update'], false, false, 'exit'], // the rollout, the ops worker
    [[host, '-c', 'x'], false, false, 'exit'],
    [[host, '-EncodedCommand', 'eAA='], false, false, 'exit'],
    [[host, '-e', 'eAA='], false, false, 'exit'],
    [[host, '-ec', 'eAA='], false, false, 'exit'],
    [[host, '-NonInteractive'], false, false, 'exit'],
    [[host, '-NoExit', '-NonInteractive'], false, false, 'exit'],
    [[host, '-File', 'install.ps1'], true, false, 'exit'],
    [[host], true, false, 'exit'], // -File, or & .\install.ps1 at a prompt (exit ends only the script there)
    [[host, '-'], false, false, 'exit'],
    [[host, 'install.ps1'], false, false, 'exit'],
    [[host], false, true, 'exit'], // input from a pipe
    [['pwsh'], false, false, 'return'],
    [['pwsh', '-NoExit', '-Command', 'x'], false, false, 'return'],
  ];
  const json = JSON.stringify(cases.map(([a, f, r]) => ({ a, f, r })));
  const r = spawnSync(powershell!, ['-NoProfile', '-NonInteractive', '-Command', `& ([scriptblock]::Create($env:FF_SB)) -Json $env:FF_JSON`], { encoding: 'utf8', env: { ...process.env, FF_PS1: PS1, FF_SB: endMode, FF_JSON: json }, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const got = r.stdout.trim().split(/\r?\n/);
  assert.deepEqual(got, cases.map((c) => c[3]), cases.map((c, i) => `${c[0].join(' ')} file=${c[1]} redirected=${c[2]}: ${got[i]}`).join('\n'));
});

test('w8016: install.ps1 keeps its exit code for -File and -Command, returns to an interactive prompt, and logs without the credential', { skip: process.platform === 'win32' ? false : 'install.ps1 runs on Windows' }, () => {
  const f = fixture();
  const env = { ...process.env, TEMP: f.temp, TMP: f.temp };
  fs.mkdirSync(f.temp);
  try {
    const run = (args: string[], stdin: 'pipe' | 'ignore' = 'pipe') => {
      const r = spawnSync('powershell.exe', args, { encoding: 'utf8', env, timeout: 120_000, stdio: [stdin, 'pipe', 'pipe'] });
      return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
    };
    const sb = `& ([scriptblock]::Create((Get-Content -Raw -LiteralPath '${PS1}'))) -Update -Root '${f.root}' -Source '${f.src}'`;

    const file = run(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Update', '-Root', f.root, '-Source', f.src]);
    assert.equal(file.code, 5, file.out);
    checkLog(f.root, file.out);
    fs.rmSync(path.join(f.root, 'logs'), { recursive: true });

    const cmd = run(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', sb]);
    assert.equal(cmd.code, 5, `as the rollout runs it: the process exits with the code\n${cmd.out}`);

    // A -NoExit host with a console for input stands in for a person's window: the installer returns and the next line runs.
    const prompt = run(['-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', `${sb}; "after: LASTEXITCODE=$LASTEXITCODE"; exit 0`], 'ignore');
    assert.match(prompt.out, /after: LASTEXITCODE=5/, `the window stays: the installer returned to the prompt\n${prompt.out}`);
    assert.equal(prompt.code, 0, prompt.out);

    // No install in the root: refused with 2, and the log is in the temp folder.
    const bare = path.join(f.dir, 'bare');
    fs.mkdirSync(bare);
    const none = run(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Update', '-Root', bare]);
    assert.equal(none.code, 2, none.out);
    assert.ok(fs.readdirSync(f.temp).some((n) => /^ff-worker-install-.*\.log$/.test(n)), `a log in the temp folder\n${none.out}`);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test('w8016: install.sh keeps its exit code and logs its whole output without the credential', { skip: process.platform === 'win32' ? 'install.sh runs on macOS and Linux' : false }, () => {
  const f = fixture();
  fs.mkdirSync(f.temp);
  try {
    const r = spawnSync('bash', [SH, '--update', '--root', f.root, '--source', f.src], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, TMPDIR: f.temp } });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 5, out);
    checkLog(f.root, out);
    assert.match(logs(f.root)[0]!, /install\.sh --update/, 'the header names the run');

    // The w8026 review: a refusal before the download ran the EXIT trap while $TEMP still held the caller's folder, and
    // deleted it. The trap deletes only the folder the script made; the caller's $TEMP (with a file in it) survives.
    const callers = path.join(f.dir, 'callers-temp');
    fs.mkdirSync(callers);
    fs.writeFileSync(path.join(callers, 'keep.txt'), 'mine');
    for (const args of [['--ref', 'abc1234'], ['--source', f.src]]) {
      const k = spawnSync('bash', [SH, '--update', '--root', f.root, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, TMPDIR: f.temp, TEMP: callers } });
      assert.ok(k.status !== 0, `${args.join(' ')}: ${k.stdout}\n${k.stderr}`);
      assert.equal(fs.readFileSync(path.join(callers, 'keep.txt'), 'utf8'), 'mine', `${args.join(' ')}: the caller's $TEMP folder is left whole`);
    }
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});
