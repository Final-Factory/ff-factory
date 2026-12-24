// w11053: on BEAST (noLoadTests ON) worker a67ec65c started about 30 FFU client runs through its own go.sh as `cd /tmp; bash
// go.sh ...`; only the full path, `bash $T/go.sh`, was refused. The guard judges a launch the same however its script is
// called, in bash, PowerShell and cmd, on Windows, macOS and Linux. Nothing is started: the guard is only asked, and the exe
// does not exist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxGuard } from './guard.ts';
import { checkWorkBarsLaunch, detectWorkload } from './workBarsGuard.ts';

const WHY = 'lothsahn (w8509): "Avoid load tests on beast as it has a failing CPU"';
const FLAGS = '--headless-window --size 1280x720 --ui-script run.ffs';

interface Disk {
  platform: NodeJS.Platform;
  tmp: string;
  cwd: string;
  exe: string;
}
const DISKS: Disk[] = [
  { platform: 'win32', tmp: 'F:/ffw/tmp/ffa-a', cwd: 'F:/ffw/sandboxes/slot2', exe: 'F:/none/ffu-w11053.exe' },
  { platform: 'darwin', tmp: '/Users/u/ffw/tmp/ffa-a', cwd: '/Users/u/ffw/sandboxes/slot2', exe: '/none/ffu-w11053' },
  { platform: 'linux', tmp: '/home/u/ffw/tmp/ffa-a', cwd: '/home/u/ffw/sandboxes/slot2', exe: '/none/ffu-w11053' },
];

const FILES = (exe: string): Record<string, string> => ({
  'go.sh': `#!/bin/bash\n"${exe}" "$@" --vsync off --frame-cap off ${FLAGS}\n`,
  go: `#!/usr/bin/env bash\n"${exe}" "$@" --vsync off --frame-cap off ${FLAGS}\n`,
  'go.ps1': `param([string]$Name)\n& "${exe}" --name $Name --vsync off --frame-cap off ${FLAGS}\n`,
  'go.cmd': `@echo off\r\n"${exe}" %* --vsync off --frame-cap off ${FLAGS}\r\n`,
  'outer.sh': '#!/bin/bash\ncd "$(dirname "$0")"\n./go.sh a\n',
  'outer.cmd': '@echo off\r\ncall "%~dp0go.cmd" a\r\n',
  'outer.ps1': '& "$PSScriptRoot\\go.ps1" a\n',
  'capped.sh': `#!/bin/bash\n"${exe}" "$@" --vsync off --frame-cap 60 --seconds 8 ${FLAGS}\n`,
  'clip.sh': `#!/bin/bash\n"${exe}" --connect 127.0.0.1:4000 --clip out.mp4 --seconds 10 "$@"\n`,
  'build.sh': '#!/bin/bash\ncargo build -p ffu-client --release\ncargo test -p ffu-sim\n',
  'run.ffs': 'wait 3s\n',
});

/** The files of one disk. Windows ignores case; the POSIX /tmp is a folder of its own and holds the same files. */
function reader(d: Disk): (p: string) => string | undefined {
  const norm = (p: string) => (d.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p);
  const files = new Map<string, string>();
  for (const [name, text] of Object.entries(FILES(d.exe))) {
    files.set(norm(`${d.tmp}/${name}`), text);
    if (d.platform !== 'win32') files.set(`/tmp/${name}`, text);
  }
  return (p) => files.get(norm(p));
}
const envOf = (d: Disk) => ({ TMPDIR: d.tmp, TEMP: d.tmp, TMP: d.tmp });
const detect = (d: Disk, command: string) => detectWorkload(command, { cwd: d.cwd, env: envOf(d), readFile: reader(d), platform: d.platform });

const BASH = (d: Disk): Record<string, string> => ({
  'the refused call, by its full path': `T=${d.tmp}\nbash $T/go.sh a 60 x.ffs`,
  'the incident: cd /tmp; bash go.sh': 'cd /tmp; bash go.sh a 60 x.ffs > a.log 2>&1',
  'cd /tmp && ./go.sh': 'cd /tmp && ./go.sh a',
  'cd on its own line, then a loop': 'cd /tmp\nexport FFU_CRASH_ENDPOINT=off\nfor n in 200 300; do bash go.sh d$n 40 x.ffs; done',
  'cd $TMPDIR': 'cd "$TMPDIR" && bash go.sh a',
  'cd ${TMPDIR:-/tmp}': 'cd ${TMPDIR:-/tmp}; bash ./go.sh a',
  'pushd /tmp': 'pushd /tmp >/dev/null; bash go.sh a; popd',
  'a subshell': '(cd /tmp && bash go.sh a)',
  'a brace group': '{ cd /tmp; bash go.sh; }',
  'a background job': 'cd /tmp; bash go.sh a & bash go.sh b & wait',
  'cd - back to it': 'cd /tmp; cd /; cd -; bash go.sh a',
  'cd into a folder the scan cannot read, then back': 'cd /tmp; cd "$(mktemp -d)"; bash "$OLDPWD/go.sh" a',
  '$PWD': 'cd /tmp; bash "$PWD/go.sh" a',
  '$(pwd)': 'cd /tmp; bash "$(pwd)/go.sh" a',
  'cygpath into a variable': 'T=$(cygpath -m "$TMPDIR"); bash $T/go.sh a',
  'cygpath in the call': 'bash "$(cygpath -u "$TMPDIR/go.sh")" a',
  'an option with a value before the script': 'bash -o pipefail /tmp/go.sh a',
  'bash -x': 'bash -x /tmp/go.sh a',
  'the script on stdin': 'bash < /tmp/go.sh',
  'bash -s with arguments': 'bash -s -- a 60 < /tmp/go.sh',
  'cat into bash': 'cat /tmp/go.sh | bash',
  'sed into bash': "sed 's/a/b/' /tmp/go.sh | bash -s a",
  'echo into bash': 'echo "cd /tmp && bash go.sh a" | bash',
  'process substitution': 'bash <(cat /tmp/go.sh) a',
  'eval of its text': 'eval "$(cat /tmp/go.sh)"',
  'bash -c of its text': 'bash -c "$(cat /tmp/go.sh)"',
  'bash -c with cd': "bash -c 'cd /tmp; bash go.sh a'",
  'bash -lc': 'bash -lc "cd /tmp && ./go.sh a"',
  'source': 'cd /tmp; source go.sh a',
  'the dot command': 'cd /tmp; . ./go.sh a',
  'no extension': 'cd "$TMPDIR"; chmod +x go; ./go a',
  'no extension, by path': '"$TMPDIR/go" a',
  'bash with no extension': 'cd /tmp; bash go a',
  'found on PATH': 'cd /tmp; PATH=/tmp:$PATH go.sh a',
  'xargs': 'seq 3 | xargs -n1 bash /tmp/go.sh',
  'xargs -I of a script': 'ls *.ffs | xargs -I{} /tmp/go.sh {}',
  'flock': 'flock /tmp/l bash /tmp/go.sh a',
  'env -C': 'env -C /tmp bash go.sh a',
  'env -u': 'env -u DISPLAY bash /tmp/go.sh a',
  'nohup and setsid': 'cd /tmp; nohup setsid bash go.sh a > a.log 2>&1 &',
  'timeout': 'cd /tmp; timeout -k 3 -s TERM 60 bash go.sh a',
  'find -exec': 'find /tmp -name "*.ffs" -exec bash /tmp/go.sh {} \\;',
  'a wrapper the scan does not know': 'python /opt/memrun.py bash /tmp/go.sh a',
  'a copy made in the same command': 'cd /tmp; cp go.sh g2.sh; bash g2.sh a',
  'a move into another folder': 'mkdir -p /srv/w && mv /tmp/go.sh /srv/w/g3.sh && bash /srv/w/g3.sh',
  'a sed of a capped script': "cd /tmp; sed 's/--frame-cap 60/--frame-cap off/' capped.sh > g4.sh; bash g4.sh a",
  'a sed -i of a capped script': "cd /tmp; sed -i 's/--frame-cap 60/--frame-cap off/' capped.sh; bash capped.sh a",
  'a script made with echo': `echo '"${d.exe}" --vsync off --frame-cap off' > /tmp/e.sh; bash /tmp/e.sh`,
  'a script made with printf': `printf '#!/bin/bash\\n"${d.exe}" --uncapped\\n' > /tmp/p; chmod +x /tmp/p; /tmp/p`,
  'a loop over scripts': 'cd /tmp; for s in go.sh capped.sh; do bash $s a; done',
  'a script that calls the script': 'bash /tmp/outer.sh',
  'a function': 'run() { bash go.sh "$1"; }; cd /tmp; run a',
  'command substitution': 'cd /tmp; out=$(bash go.sh a); echo "$out"',
  backticks: 'cd /tmp; out=`bash go.sh a`; echo "$out"',
  'an if': 'cd /tmp; if ! bash go.sh a; then echo bad; fi',
  'a script it cannot find, given the client': `bash "$(find / -name leg.sh)" ${d.exe} a.ffs`,
  'a script it cannot find, given client flags': 'bash $K/leg.sh --headless-window --ui-script a.ffs',
});

const WINDOWS_ONLY = (d: Disk): Record<string, string> => ({
  'cd /f/... (Git Bash)': `cd /f${d.tmp.slice(2)}; bash go.sh a`,
  'cd /cygdrive/f/...': `cd /cygdrive/f${d.tmp.slice(2)}; bash go.sh a`,
  "Git Bash by its full path": `"C:/Program Files/Git/bin/bash.exe" -c "cd /tmp && bash go.sh a"`,
  'cmd from Git Bash': 'cmd //c "cd /d %TEMP% && go.cmd a"',
});

const POWERSHELL: Record<string, string> = {
  'Set-Location, then .\\go.ps1': 'Set-Location $env:TEMP; .\\go.ps1 a',
  'Set-Location -LiteralPath': 'Set-Location -LiteralPath "$env:TEMP"; & .\\go.ps1 a',
  'Push-Location': 'Push-Location $env:TEMP\n.\\go.ps1 -Name a\nPop-Location',
  'no extension': 'cd $env:TEMP; .\\go a',
  'pwsh -File': 'cd $env:TEMP; pwsh -NoProfile -File go.ps1 a',
  'pwsh -WorkingDirectory': 'pwsh -WorkingDirectory $env:TEMP -File go.ps1 a',
  'powershell -Command': 'powershell -NoProfile -Command "cd $env:TEMP; .\\go.ps1 a"',
  'Join-Path': '& (Join-Path $env:TEMP "go.ps1") a',
  'dot-sourced': '. "$env:TEMP\\go.ps1" a',
  'Start-Process in its folder': 'Start-Process powershell -WorkingDirectory $env:TEMP -ArgumentList "-File","go.ps1","a" -Wait',
  'Start-Process of bash': 'Start-Process bash -ArgumentList "go.sh","a" -WorkingDirectory $env:TEMP',
  'Start-Job': 'Start-Job { cd $env:TEMP; .\\go.ps1 a } | Wait-Job',
  'Invoke-Expression of its text': 'Invoke-Expression (Get-Content "$env:TEMP\\go.ps1" -Raw)',
  'its text into iex': 'Get-Content "$env:TEMP\\go.ps1" -Raw | iex',
  'a script block of its text': '& ([scriptblock]::Create((Get-Content "$env:TEMP\\go.ps1" -Raw)))',
  'a copy made in the same command': 'cd $env:TEMP; Copy-Item go.ps1 g2.ps1; .\\g2.ps1 a',
  'ForEach-Object': '1..3 | ForEach-Object { & "$env:TEMP\\go.ps1" $_ }',
  'a script that calls the script': '& "$env:TEMP\\outer.ps1"',
  'bash from PowerShell': 'cd $env:TEMP; bash go.sh a',
  'cmd from PowerShell': 'cd $env:TEMP; cmd /c go.cmd a',
};

const CMD: Record<string, string> = {
  'cd /d and the bare name': 'cmd /c "cd /d %TEMP% && go.cmd a"',
  'cd /d and no extension': 'cmd /c "cd /d %TEMP% && go a"',
  'by path': 'cmd /c "%TEMP%\\go.cmd" a',
  'call': 'cmd /c "cd /d %TEMP% & call go.cmd a"',
  'pushd': 'cmd /s /c "pushd %TEMP% && go.cmd a"',
  'start /D': 'cmd /c start "" /D %TEMP% /wait go.cmd a',
  '%CD%': 'cmd /c "cd /d %TEMP% && call %CD%\\go.cmd a"',
  'a script that calls the script': 'cmd /c "%TEMP%\\outer.cmd"',
  'a for loop': 'cmd /c "cd /d %TEMP% && for %i in (1 2) do go.cmd %i"',
  'a copy made in the same command': 'cmd /c "cd /d %TEMP% && copy go.cmd g2.cmd && g2.cmd a"',
};

const ORDINARY = (d: Disk): Record<string, string> => ({
  'the capped script': 'cd /tmp; bash capped.sh a',
  'the self-paced clip': 'cd /tmp; bash clip.sh --hud',
  'a build script': 'cd /tmp; bash build.sh',
  'a build script by a path it cannot read': 'eval "$(ffu-slot where)"; cd "$FFU_DIR"; bash scripts/hashcheck.sh --quick',
  'a script of the skills': 'bash "$FF_SKILLS/ffu-build-test/ci_local.sh"',
  'reading the script': 'cd /tmp; cat go.sh; grep -n "vsync" go.sh; wc -l go.sh; sed -n 1,20p go.sh',
  'editing the script': "cd /tmp; sed -i 's/60/30/' go.sh; chmod +x go.sh; bash -n go.sh",
  'searching for a bash call': 'grep -rn "bash go.sh" /tmp/notes.md; rg -n bash /tmp/go.sh; git log --grep "bash /tmp/go.sh"',
  'giving the script a cap, then running it': "cd /tmp; sed -i 's/--frame-cap off/--frame-cap 60/' go.sh && bash go.sh a",
  'a build, then copying the client': `cargo build -p ffu-client --release && cp ${d.exe} /tmp/bin/`,
  'the Go compiler': 'cd /tmp; go build ./...',
  'cargo test': 'cd /tmp; cargo test -p ffu-client --test it -- ui_drive > t.log 2>&1; tail -40 t.log',
  'npm, git and python': 'cd /tmp; npm run typecheck; git status; python -m http.server',
});

for (const d of DISKS) {
  const forms = { ...Object.fromEntries(Object.entries({ ...BASH(d), ...(d.platform === 'win32' ? WINDOWS_ONLY(d) : {}) }).map(([k, v]) => [`bash: ${k}`, v])), ...Object.fromEntries(Object.entries(POWERSHELL).map(([k, v]) => [`PowerShell: ${k}`, v])), ...Object.fromEntries(Object.entries(CMD).map(([k, v]) => [`cmd: ${k}`, v])) };
  for (const [name, command] of Object.entries(forms)) {
    test(`w11053: ${d.platform}: ${name}`, () => {
      const found = detect(d, command);
      assert.ok(found.loadOrUncapped, `noLoadTests misses it: ${command}`);
      assert.ok(found.gpuLaunch, `noGpuWork and a refused bench lock miss it: ${command}`);
    });
  }
  for (const [name, command] of Object.entries(ORDINARY(d))) {
    test(`w11053: ${d.platform}: allowed with noLoadTests: ${name}`, () => assert.equal(detect(d, command).loadOrUncapped, undefined, command));
  }
}

// Step 3: a launch that is really held to a rate.
const CAPPED: Record<string, string> = {
  '--vsync off --frame-cap 60': `EXE --vsync off --frame-cap 60 ${FLAGS}`,
  'the flags the other way round, with =': `EXE --frame-cap=30 --vsync=off ${FLAGS}`,
  'ended by --seconds': `EXE --vsync off --frame-cap 60 --seconds 8 ${FLAGS}`,
  'its flags in an array': `A=(--vsync off --frame-cap 60 ${FLAGS})\nEXE "\${A[@]}" --name a`,
  'through Start-Process': 'Start-Process -FilePath "EXE" -ArgumentList "--vsync","off","--frame-cap","60","--ui-script","a.ffs" -Wait',
  'a connected clip': 'EXE --connect 127.0.0.1:4000 --clip out.mp4 --seconds 10',
  'a connected clip at 60 fps': 'EXE --connect 127.0.0.1:4000 --clip out.mp4 --fps 60 --seconds 10',
};
const NOT_CAPPED: Record<string, string> = {
  'a cap of 144': 'EXE --vsync off --frame-cap 144',
  'a cap of 0': 'EXE --vsync off --frame-cap 0',
  'no cap': 'EXE --vsync off',
  'cap off after a cap': 'EXE --vsync off --frame-cap 60 --frame-cap off',
  'a cap it cannot read': 'EXE --vsync off --frame-cap $CAP',
  'a cap that vertical sync leaves unused': 'EXE --frame-cap 60 --seconds 8 --headless-window',
  'a capped run beside an uncapped one': 'EXE --vsync off --frame-cap 60; EXE --vsync off',
  'a capped run that also times its frames': 'FFU_FRAME_TRACE=t.csv EXE --vsync off --frame-cap 60',
  'a capped run with frame timing set before it': 'export FFU_FRAME_TRACE=t.csv; EXE --vsync off --frame-cap 60',
  'a local clip, drawn as fast as it can': 'EXE --new-game 7 --clip out.mp4 --seconds 10',
  'a connected clip at 120 fps': 'EXE --connect 127.0.0.1:4000 --clip out.mp4 --fps 120 --seconds 10',
  'a connected --world clip': 'EXE --connect 127.0.0.1:4000 --world --clip out.mp4 --seconds 10',
};
for (const d of DISKS) {
  test(`w11053: ${d.platform}: a run held to 60 fps or a self-paced clip is no load test, but is still GPU work`, () => {
    for (const [name, command] of Object.entries(CAPPED)) {
      const found = detect(d, command.replaceAll('EXE', d.exe));
      assert.equal(found.loadOrUncapped, undefined, name);
      assert.ok(found.gpuLaunch, name);
    }
  });
  test(`w11053: ${d.platform}: a run that is not really capped stays refused`, () => {
    for (const [name, command] of Object.entries(NOT_CAPPED)) assert.ok(detect(d, command.replaceAll('EXE', d.exe)).loadOrUncapped, name);
  });
}

test('w11053: the refusal names the capped flags and the self-paced clip', () => {
  const d = DISKS[0];
  const said = checkWorkBarsLaunch('cd /tmp; bash go.sh a', { cwd: d.cwd, env: envOf(d), readFile: reader(d), platform: d.platform, workBars: () => ({ noLoadTests: WHY }) }) ?? '';
  assert.match(said, /--vsync off --frame-cap 60/);
  assert.match(said, /--connect <addr> --clip out\.mp4 --seconds <n>/);
});

test('w11053: noGpuWork and a refused bench lock refuse the incident call too', () => {
  for (const d of DISKS) {
    const o = { cwd: d.cwd, env: envOf(d), readFile: reader(d), platform: d.platform };
    assert.match(checkWorkBarsLaunch('cd /tmp; bash capped.sh a', { ...o, workBars: () => ({ noGpuWork: WHY }) }) ?? '', /noGpuWork ON/);
    assert.match(checkWorkBarsLaunch('cd /tmp; bash capped.sh a', { ...o, benchRefusal: () => ({ at: '', what: '', reason: 'no timed runs' }) }) ?? '', /exclusive bench lock was refused/);
  }
});

test('w11053: the hook refuses each form on this computer, with real files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11053-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const d: Disk = { platform: process.platform, tmp: dir.replace(/\\/g, '/'), cwd: os.homedir(), exe: path.join(dir, 'none', 'ffu-w11053.exe').replace(/\\/g, '/') };
  for (const [name, text] of Object.entries(FILES(d.exe))) fs.writeFileSync(path.join(dir, name), text);
  const guard = sandboxGuard({ sandboxId: 'agent1', sandboxPath: dir, protectedPaths: [], workBars: () => ({ noLoadTests: WHY }), env: envOf(d) });
  const reason = async (tool: string, command: string) => {
    const res = (await guard({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, cwd: d.cwd } as never, 'tu-1', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    return res?.hookSpecificOutput?.permissionDecision === 'deny' ? (res.hookSpecificOutput.permissionDecisionReason ?? 'denied') : '';
  };
  const cases: [string, string][] = [
    ...['cd "$TMPDIR"; bash go.sh a', 'cd "$TMPDIR"; ./go a', 'cat "$TMPDIR/go.sh" | bash', 'cd "$TMPDIR"; cp go.sh g2.sh; bash g2.sh', ...(process.platform === 'win32' ? ['cd /tmp; bash go.sh a'] : [])].map((c): [string, string] => ['Bash', c]),
    ...['cd $env:TEMP; .\\go.ps1 a', 'cmd /c "cd /d %TEMP% && go.cmd a"'].map((c): [string, string] => ['PowerShell', c]),
  ];
  for (const [tool, command] of cases) assert.match(await reason(tool, command), /noLoadTests ON/, command);
  assert.equal(await reason('Bash', 'cd "$TMPDIR"; bash capped.sh a'), '');
  assert.equal(await reason('Bash', 'cd "$TMPDIR"; bash build.sh'), '');
});

test('w11053: what builds and tests say or name starts no client', () => {
  // Each was refused in a replay of 382 scripts workers had written, or was refused before it.
  const texts: Record<string, string> = {
    'a comment that names a script': 'bash build_player.sh # the flags; bash capped.sh sets them\n# see also; bash go.sh\n',
    'a comment that starts with the engine': "#!/bin/bash\n# pdbs were left over; ffu PR 1490's check run 4683\ncargo test --workspace\n",
    "a crate's test program": 'H=target/debug/deps/ffu_headless-e37112dce51240f5.exe\npython capped.py 8 1500 "$H" players_saves_keep --nocapture\n"$H" ff1\n',
    'the ledger server': 'target/debug/ffu-ledger --listen 127.0.0.1:0\n',
    'bots, which draw nothing': 'target/release/ffu-bots run --connect 127.0.0.1:4000 --bots 4 --seconds "$SECS"\n',
  };
  for (const d of DISKS) {
    for (const [name, text] of Object.entries(texts)) {
      const r = (p: string) => (p.replace(/\\/g, '/') === `${d.tmp}/ordinary.sh` ? text : reader(d)(p));
      const found = detectWorkload('cd "$TMPDIR"; bash ordinary.sh', { cwd: d.cwd, env: envOf(d), platform: d.platform, readFile: r });
      assert.deepEqual([found.gpuLaunch, found.loadOrUncapped], [undefined, undefined], `${d.platform}: ${name}`);
    }
  }
  const cmd = '@echo off\r\nset FFU_DIR=V:/slots/slot2/ffu\r\ncd /d V:\\slots\\slot2\\ffu\r\ncargo %*\r\n';
  const found = detectWorkload('cmd /c "F:\\ffw\\tmp\\ffa-a\\run_cargo.cmd build"', { cwd: DISKS[0].cwd, env: envOf(DISKS[0]), platform: 'win32', readFile: (p) => (/run_cargo\.cmd$/.test(p) ? cmd : undefined) });
  assert.deepEqual([found.gpuLaunch, found.loadOrUncapped], [undefined, undefined]);
});

test('w11053: a comment mark inside quotes hides no launch', () => {
  for (const d of DISKS) {
    assert.ok(detect(d, `echo "a # b"; ${d.exe} --vsync off`).loadOrUncapped);
    assert.ok(detect(d, `echo "run # 2; done" && bash "$TMPDIR/go.sh" a`).loadOrUncapped);
  }
});

test('w11053: one check reads each file once and stops at a bound, since it runs before every shell command', () => {
  const d = DISKS[2];
  const reads = new Map<string, number>();
  // 40 scripts that each call all the others with new arguments, from folders of their own.
  const body = Array.from({ length: 40 }, (_, i) => `cd /srv/f${i}; bash $TMPDIR/s${i}.sh "$1${i}" word${i} other${i}`).join('\n');
  detectWorkload(`${body}\nbash $TMPDIR/s1.sh`, {
    cwd: d.cwd,
    env: envOf(d),
    platform: d.platform,
    readFile: (p) => {
      reads.set(p, (reads.get(p) ?? 0) + 1);
      return /\/s\d+\.sh$/.test(p) ? body : undefined;
    },
  });
  assert.ok(reads.size > 0 && reads.size <= 1500, `${reads.size} files looked up`);
  assert.equal(Math.max(...reads.values()), 1);
});
