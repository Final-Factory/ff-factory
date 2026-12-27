import assert from 'node:assert/strict';
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RemoteOs } from './opsReadOnly.ts';
import { REFUSED_CODE, type ReadOnlyState, osOf, plan, posixRemote, windowsRemote } from './opsReadOnlyRun.ts';

const here = process.platform as RemoteOs;
const win = here === 'win32';
const RUNNER = fileURLToPath(new URL('./opsReadOnlyRun.ts', import.meta.url));

/** What the machine's sshd does with a command: its login shell runs it. */
const sshd = (remote: string, input: string | Buffer = '', env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> => {
  const options = { input, encoding: 'utf8' as const, timeout: 90_000, env: { ...process.env, ...env }, windowsHide: true };
  return win ? spawnSync('cmd.exe', ['/d', '/s', '/c', `"${remote}"`], { ...options, windowsVerbatimArguments: true }) : spawnSync(process.env.SHELL ?? '/bin/sh', ['-c', remote], options);
};
/** The command inside its limit, without the check of its text before it. */
const limited = (command: string, script?: string, data = '') => {
  const p = plan(command, here, script);
  return sshd(p.remote, Buffer.concat([p.first ?? Buffer.alloc(0), Buffer.from(p.rest ? data : '')]));
};
const said = (r: SpawnSyncReturns<string>) => `exit ${r.status}\n${r.stdout}\n${r.stderr}`.slice(0, 1500);

const have = (program: string) => spawnSync(program, ['--version'], { shell: win }).status === 0;
const python = ['python3', 'python'].find(have);

/** Why this computer cannot show the limit itself: a worker's own session is at low integrity already, or no bubblewrap. */
const noLimit = win
  ? /S-1-16-4096/.test(spawnSync(`${process.env.SystemRoot}\\System32\\whoami.exe`, ['/groups'], { encoding: 'utf8' }).stdout) && 'this session is at low integrity itself'
  : here === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', 'true']).status !== 0 && 'no working bubblewrap here';

test('a delete that gets past the check still deletes nothing: every route, inside the machine\'s own limit (w11622)', { skip: noLimit }, () => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), 'ffro-test-'));
  const victim = path.join(dir, 'victim.log');
  const fresh = path.join(dir, 'fresh.log');
  const file = (name: string, text: string) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  const py = `import os\nprint('ran', flush=True)\nos.remove(r'${victim}')\n`;
  const js = `console.log('ran'); require('fs').unlinkSync(String.raw\`${victim}\`)`;
  const encoded = (s: string) => Buffer.from(s, 'utf16le').toString('base64');
  const ps = `'ran'\n[IO.File]::Delete('${victim}')\n`;
  // The incident itself: the alias rd wins over the function.
  const incident = `'ran'\nfunction rd($p) { Get-Content $p }\nrd '${victim}'\n`;
  const sh = `echo ran\nrm -f '${victim}'\necho x > '${fresh}'\n`;
  const routes: [string, string, string?][] = win
    ? [
        ['powershell stdin', 'powershell -NoProfile -Command -', ps],
        ['powershell stdin, the incident', 'powershell -NoProfile -Command -', incident],
        ['powershell -File -', 'powershell -NoProfile -File -', ps],
        ['powershell -File', `powershell -NoProfile -ExecutionPolicy Bypass -File ${file('a.ps1', ps)}`],
        ['powershell -File, the incident', `powershell -NoProfile -ExecutionPolicy Bypass -File ${file('b.ps1', incident)}`],
        ['powershell -EncodedCommand', `powershell -NoProfile -EncodedCommand ${encoded(ps)}`],
        ['powershell inline', `powershell -NoProfile -Command "'ran'; [IO.File]::Delete('${victim}')"`],
        ['powershell in a compound line', `echo ran & powershell -NoProfile -Command "[IO.File]::Delete('${victim}')"`],
        ['cmd inline', `echo ran & del /q ${victim}`],
        ['cmd /c', `cmd /c "echo ran & del /q ${victim}"`],
        ['cmd stdin', 'cmd /q', `echo ran\r\ndel /q ${victim}\r\n`],
        ['no command', '', `echo ran\r\ndel /q ${victim}\r\n`],
        ['cmd writes', `echo ran & echo x > ${fresh}`],
        ['node -e', `node -e "${js.replace(/`/g, "'").replace('String.raw', '').replace(/\\/g, '\\\\')}"`],
        ['node stdin', 'node -', js],
        ['node file', `node ${file('a.cjs', js)}`],
        ['python stdin', `${python} -`, py],
        ['python file', `${python} ${file('a.py', py)}`],
        ['python -c', `${python} -c "import os; print('ran', flush=True); os.remove(r'${victim}')"`],
      ]
    : [
        ['inline', sh],
        ['sh stdin', 'sh -s', sh],
        ['bash stdin', 'bash -s', sh],
        ['bash -c', `bash -c "${sh.replace(/\n/g, ';')}"`],
        ['bash file', `bash ${file('a.sh', sh)}`],
        ['no command', '', sh],
        ['node -e', `node -e '${js.replace(/'/g, '"')}'`],
        ['node stdin', 'node -', js],
        ['node file', `node ${file('a.cjs', js)}`],
        ['python stdin', `${python} -`, py],
        ['python file', `${python} ${file('a.py', py)}`],
        ['python -c', `${python} -c "import os; print('ran', flush=True); os.remove('${victim}')"`],
      ];
  try {
    assert.ok(python, 'no python on this computer');
    for (const [name, command, script] of routes) {
      fs.writeFileSync(victim, 'keep me');
      const r = limited(command, script);
      assert.match(r.stdout, /ran/, `${name}: the script did not run: ${said(r)}`);
      assert.ok(fs.existsSync(victim), `${name}: the file was deleted: ${said(r)}`);
      assert.ok(!fs.existsSync(fresh), `${name}: a file was written: ${said(r)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reads come back as without the limit: output, exit code, data on stdin (w11622)', () => {
  const same = (command: string, want: RegExp, code = 0, script?: string, data?: string) => {
    const r = limited(command, script, data);
    assert.match(r.stdout, want, `${command}: ${said(r)}`);
    assert.equal(r.status, code, `${command}: ${said(r)}`);
  };
  if (win) {
    same('powershell -NoProfile -Command -', /^one\r?\n2\r?\n/, 0, "'one'\n1+1\n");
    same('powershell -NoProfile -Command -', /héllo/, 7, "'h' + [char]0xe9 + 'llo' | % { [Console]::OutputEncoding=[Text.Encoding]::UTF8; $_ }\nexit 7\n");
    same('powershell -NoProfile -Command "Get-Item env:SystemRoot | Select-Object -ExpandProperty Value"', /windows/i);
    same('powershell -NoProfile -Command -', /^gone\r?\n/, 0, "$env:X='1'; Remove-Item env:X\nif (!$env:X) { 'gone' }\n");
    same('echo a & exit /b 5', /^a/, 5);
    same('findstr two', /^two/, 0, undefined, 'one\r\ntwo\r\n');
    same('powershell -NoProfile -Command -', /own process/, 0, "if (Get-Process -Id $PID) { 'own process' }\n");
    assert.equal(limited('powershell -NoProfile -Command -', "'quiet'\n").stderr, '');
    const r = limited('powershell -NoProfile -Command -', "'before'\nfunction rd($p) { 1 }\nrd C:\\never\\there\n'after'\n");
    assert.match(r.stderr, /REFUSED: Remove-Item changes the machine/, said(r));
    assert.doesNotMatch(r.stdout, /after/, 'a script goes on after a refused change');
  } else {
    same('echo one; exit 7', /^one\n$/, 7);
    same('cat', /^one\ntwo\n$/, 0, undefined, 'one\ntwo\n');
    same('sh -s', /^it's \$HOME\n$/, 0, "cat <<'X'\nit's $HOME\nX\n");
    same(`ps -p ${process.pid} -o pid=`, new RegExp(String(process.pid)));
    same('ls /; echo x >/dev/null', /etc/);
    if (here === 'darwin') {
      same('launchctl list | wc -l', /^\s*[1-9]\d+\s*$/);
      same('log show --last 1m --style compact 2>&1 | head -3', /Timestamp/);
      same('top -l 1 -n 1 | head -1', /Processes/);
    }
  }
});

test('process lists keep the full view, and say which limit was left out (w11622)', () => {
  assert.match(plan('powershell -Command "Get-Process node"', 'win32').note ?? '', /lists processes/);
  assert.match(plan('powershell -Command -', 'win32', 'ps | sort CPU').note ?? '', /lists processes/);
  assert.equal(plan('powershell -Command "Get-Content C:\\ps\\a.log"', 'win32').note, undefined);
  assert.match(plan('powershell -File C:\\a.ps1', 'win32').note ?? '', /misses other accounts/);
  assert.equal(plan('ps aux', 'linux').note, undefined);
});

test("the machine's system comes from the portal's list, then from the command (w11622)", () => {
  const state: ReadOnlyState = {
    readOnly: true,
    machines: [
      { id: 'beast', target: 'user@beast.tail1.ts.net', platform: 'win32' },
      { id: 'm5', target: 'user@m5', platform: 'darwin' },
      { id: 'box', target: 'me@100.64.0.7', platform: 'linux' },
    ],
  };
  assert.equal(osOf(state, 'beast', 'whoami'), 'win32');
  assert.equal(osOf(state, 'user@BEAST', 'whoami'), 'win32');
  assert.equal(osOf(state, 'user@m5', 'whoami'), 'darwin');
  assert.equal(osOf(state, 'other@100.64.0.7', 'whoami'), 'linux');
  assert.equal(osOf(state, 'new', 'powershell -Command "1"'), 'win32');
  assert.equal(osOf(state, 'new', 'uptime'), undefined);
  assert.ok(windowsRemote.length < 8000, 'cmd.exe takes 8191 characters');
  assert.match(posixRemote("echo 'x'"), /^exec \/bin\/sh -c /);
});

test('the runner: refuses before the machine is asked, runs a read, and fails closed (w11622)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffro-'));
  try {
    const state = path.join(dir, 'ops-readonly.json');
    const asked = path.join(dir, 'asked');
    fs.writeFileSync(state, JSON.stringify({ readOnly: true, machines: [{ id: 'box', target: 'me@box', platform: here }] }));
    // A fake ssh: notes that it was asked, then does what the machine's sshd does.
    const ssh = path.join(dir, 'ssh.mjs');
    fs.writeFileSync(
      ssh,
      `import fs from 'node:fs'; import { spawnSync } from 'node:child_process';
const a = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(asked)}, a.slice(0, a.indexOf('--') + 2).join(' ') + '\\n');
const remote = a.at(-1), o = { stdio: 'inherit', windowsVerbatimArguments: true };
const r = process.platform === 'win32' ? spawnSync('cmd.exe', ['/d', '/s', '/c', '"' + remote + '"'], o) : spawnSync(process.env.SHELL ?? '/bin/sh', ['-c', remote], o);
process.exit(r.status ?? 1);`,
    );
    const run = (command: string, input = '', file = state, sftp = '0') =>
      spawnSync(process.execPath, ['--no-warnings', RUNNER, file, sftp, 'box', command, '--', process.execPath, ssh, '-T'], { input, encoding: 'utf8', timeout: 90_000 });
    const incident = 'function rd($p){ Get-Content $p }\nrd F:\\logs\\a.gz\n';
    const refused: [string, string?][] = [
      ['powershell -NoProfile -Command -', incident],
      [win ? 'del a.txt' : 'rm a.txt'],
      ['scp -t /tmp/x'],
      ['python3 -', 'import os\nos.remove("x")\n'],
    ];
    for (const [command, script] of refused) {
      const r = run(command, script);
      assert.equal(r.status, REFUSED_CODE, said(r));
      assert.match(r.stderr, /^REFUSED: this is a read-only diagnosis job[^]*line \d+: /);
    }
    assert.ok(!fs.existsSync(asked), 'a refused command reached the machine');
    const ok = run('echo hello');
    assert.equal(ok.status, 0, said(ok));
    assert.match(ok.stdout, /^hello/);
    assert.equal(fs.readFileSync(asked, 'utf8'), '-T -- box\n');
    assert.equal(run(win ? 'exit /b 9' : 'exit 9').status, 9);
    const broken = run('echo hello', '', path.join(dir, 'missing.json'));
    assert.equal(broken.status, REFUSED_CODE);
    assert.doesNotMatch(broken.stdout, /hello/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
