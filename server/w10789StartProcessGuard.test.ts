// w10789: on BEAST (noLoadTests ON) worker 84f1148a ran the FFU client uncapped twice, through a .ps1 that calls Start-Process
// and through an inline Start-Process, and the guard let both pass. Every launch shape is refused here for each provider's
// shell tool; builds, tests and functional client runs stay allowed. Nothing is started: the guard is only asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxGuard } from './guard.ts';
import { toolInputOf, toolNameOf } from './agyQuery.ts';

type GuardDecision = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };

const bars = { noLoadTests: 'lothsahn (w8509): "Avoid load tests on beast as it has a failing CPU"' };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10789-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const at = (name: string) => path.join(dir, name).replace(/\\/g, '/');
const file = (name: string, lines: string[]) => {
  fs.writeFileSync(path.join(dir, name), lines.join('\n'));
  return at(name);
};

const guard = sandboxGuard({ sandboxId: 'agent1', sandboxPath: dir, protectedPaths: [], workBars: () => bars, env: { TMPDIR: dir } });

async function refusal(tool: string, input: Record<string, unknown>): Promise<string> {
  const res = (await guard({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: dir } as never, 'tu-1', { signal: new AbortController().signal })) as GuardDecision;
  return res?.hookSpecificOutput?.permissionDecision === 'deny' ? (res.hookSpecificOutput.permissionDecisionReason ?? 'denied') : '';
}

/** One command as each provider's shell tool carries it. */
const PROVIDERS: [string, (command: string) => [string, Record<string, unknown>]][] = [
  ['Claude PowerShell', (command) => ['PowerShell', { command }]],
  ['Claude Bash', (command) => ['Bash', { command }]],
  ['Claude Monitor', (command) => ['Monitor', { command, description: 'watch' }]],
  ['Gemini run_command through agyQuery', (command) => {
    const call = { toolCallId: 't1', kind: 'execute', title: command, rawInput: { CommandLine: command, Cwd: dir } };
    return [toolNameOf(call as never), toolInputOf(call as never) as Record<string, unknown>];
  }],
  ['Gemini run_command by its own name', (command) => ['run_command', { CommandLine: command }]],
  ['Codex shell (argv)', (command) => ['shell', { command: ['powershell.exe', '-NoProfile', '-Command', command] }]],
  ['Codex exec_command', (command) => ['exec_command', { cmd: command }]],
];

// The script 84f1148a wrote, cut to its launch.
const reproFocus = file('repro_focus.ps1', [
  'param(',
  '    [string]$Exe,',
  '    [string]$Mode,',
  '    [string]$Vsync = "off",',
  '    [string]$FrameCap = "off",',
  '    [int]$Seconds = 4',
  ')',
  '$outFile = Join-Path $env:TEMP "out_$Mode.txt"',
  '$argsList = @("--start", "factory:2000:1", "--vsync", $Vsync, "--frame-cap", $FrameCap, "--seconds", "$Seconds")',
  '$proc = Start-Process -FilePath $Exe -ArgumentList $argsList -PassThru -RedirectStandardOutput $outFile',
  'Start-Sleep -Seconds 2',
  '$proc.WaitForExit()',
]);
const EXE = 'F:/ffw/ffu-slots/slot3/target/release/ffu.exe';

const REFUSED: Record<string, string> = {
  'launch A: a .ps1 through a variable': `$exe = "${EXE}"\n$script = "${reproFocus}"\n& $script -Exe $exe -Mode "focused" -Vsync "off" -FrameCap "off" -Seconds 4`,
  'launch A in a loop over a table of runs': `$exe = "${EXE}"\n$script = "${reproFocus}"\n$runs = @(\n  @("focused", "off", "off"),\n  @("minimized", "off", "off")\n)\nforeach ($r in $runs) {\n  & $script -Exe $exe -Mode $r[0] -Vsync $r[1] -FrameCap $r[2] -Seconds 4\n}`,
  'launch A on the script defaults': `& "${reproFocus}" -Exe "${EXE}" -Mode focused`,
  'launch A through powershell -File': `powershell -NoProfile -ExecutionPolicy Bypass -File ${reproFocus} -Exe ${EXE} -Mode focused`,
  'launch B: inline Start-Process with an ArgumentList': `$exe = "${EXE}"\n$p = Start-Process -FilePath $exe -ArgumentList @("--start","factory:2000:1","--vsync","off","--frame-cap","144","--seconds","4") -PassThru -RedirectStandardOutput "o.txt"\nStart-Sleep -Seconds 1`,
  'launch B with its list in a variable': `$a = @("--vsync", "off")\n$a += "--frame-cap", "off"\nStart-Process "${EXE}" -ArgumentList $a -Wait`,
  'launch B splatted': `$p = @{ FilePath = "${EXE}"; ArgumentList = "--vsync", "off" }\nStart-Process @p`,
  'launch B with a client it cannot name': 'Start-Process -FilePath $found.FullName -ArgumentList "--frame-cap","off"',
  'launch B with a vsync value it cannot read': `Start-Process -FilePath "${EXE}" -ArgumentList "--vsync",$mode`,
  'the call operator': `$exe = "${EXE}"; & $exe --vsync off --frame-cap off`,
  '--frame-cap off alone': `${EXE} --frame-cap off`,
  'a nested shell': `powershell -Command "Start-Process '${EXE}' -ArgumentList '--vsync','off'"`,
  'cmd start': `cmd /c start /wait ${EXE} --vsync off`,
  '[Diagnostics.Process]::Start': `[System.Diagnostics.Process]::Start("${EXE}", "--vsync off")`,
  'python subprocess': `python ${file('run.py', ['import subprocess', `subprocess.run([r"${EXE}", "--vsync", "off", "--frame-cap", "off"])`])}`,
  'a script written and run in one command': `cat > "${at('new.sh')}" <<'EOF'\n"$1" --vsync off --seconds 4\nEOF\nbash "${at('new.sh')}" ${EXE}`,
};

const STEAM_TEST = 'cargo test -p ffu-client --all-features --locked --test it -- --ignored --exact --nocapture ui_drive::hosting_on_live_steam_starts_ends_and_starts_again';
const ALLOWED: Record<string, string> = {
  'w10788, the live Steam hosting test': `$env:FFU_STEAM_PRIVATE_LOBBIES = "1"; ${STEAM_TEST}`,
  'w10788 from Git Bash': `FFU_STEAM_PRIVATE_LOBBIES=1 ${STEAM_TEST}`,
  'a functional headless client run': `${EXE} --new-game 7 --saves F:/t/saves --headless-window --size 1280x720 --ui-script F:/t/ui.json`,
  'the same through Start-Process': `$exe = "${EXE}"\n$p = Start-Process -FilePath $exe -ArgumentList @("--new-game","7","--headless-window","--ui-script","ui.json") -PassThru -Wait\n$p.ExitCode`,
  'a build and its output': `cargo build -p ffu-client --release; Get-Item "${EXE}" | Select-Object Length`,
  'unit tests': 'cargo test -p ffu-sim --locked',
  'a search for the flags': `rg -n -- "--vsync off" crates/ffu-client/src; Get-Content args.rs | Where-Object { $_ -match "--frame-cap off" }`,
  'a commit message that names a launch': `git commit -m "Refuse ffu.exe --vsync off --frame-cap off"`,
  'a commit message in a heredoc': `git commit -F - <<'EOF'\nGuard\n\n${EXE} --vsync off is refused\nEOF`,
  'writing a script without running it': `cat > "${at('later.sh')}" <<'EOF'\n${EXE} --vsync off\nEOF\ngit status`,
};

for (const [provider, call] of PROVIDERS) {
  for (const [name, command] of Object.entries(REFUSED)) {
    test(`w10789: ${provider}: refused with noLoadTests: ${name}`, async () => {
      const reason = await refusal(...call(command));
      assert.match(reason, /noLoadTests ON .*cannot run here, even when the brief names this machine\. Measure on a permitted computer instead/s);
    });
  }
  test(`w10789: ${provider}: builds, tests and functional client runs stay allowed`, async () => {
    for (const [name, command] of Object.entries(ALLOWED)) assert.equal(await refusal(...call(command)), '', name);
  });
}
