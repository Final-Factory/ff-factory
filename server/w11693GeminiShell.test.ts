// w11693: a Gemini worker (agy) names every shell call Bash, but on Windows its shell is PowerShell. The path and temp-folder
// rules read the shell that runs (guard.ts shellOf), so its calls get the PowerShell tool's verdict.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyShell, toolInputOf, toolNameOf } from './agyQuery.ts';
import { sandboxGuard } from './guard.ts';
import { OWN_TEMP_VAR } from './tmpWriteFence.ts';

const ROOT = 'V:\\ffw';
const TEMP = `${ROOT}\\tmp\\ffa-3`;
const SANDBOX = `${ROOT}\\sandboxes\\slot5`;

type Extra = { system?: boolean; other?: boolean };
const guardOf = ({ system = true, other = true }: Extra = {}) =>
  sandboxGuard({
    sandboxId: 'lothdesktop/slot5',
    sandboxPath: SANDBOX,
    protectedPaths: [],
    workerRoot: ROOT,
    prBase: () => undefined,
    evidence: () => undefined,
    tmpWriteEnforce: system,
    home: 'C:\\Users\\loth',
    env: { TMPDIR: TEMP, TEMP, TMP: TEMP, USERPROFILE: 'C:\\Users\\loth', ...(other ? { [OWN_TEMP_VAR]: 'on' } : {}) },
    gitBashTmp: () => TEMP,
  });

type Decision = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
const run = async (input: Record<string, unknown>, extra?: Extra): Promise<string> => {
  const r = (await guardOf(extra)({ hook_event_name: 'PreToolUse', cwd: SANDBOX, ...input } as never, 't1', { signal: new AbortController().signal })) as Decision;
  return r.hookSpecificOutput?.permissionDecision === 'deny' ? (r.hookSpecificOutput.permissionDecisionReason ?? 'deny') : '';
};
const gemini = (command: string, platform: NodeJS.Platform, extra?: Extra) => {
  const call = { toolCallId: 't1', kind: 'execute', title: command, rawInput: { CommandLine: command, WaitMsBeforeAsync: 10000 } } as never;
  const name = toolNameOf(call);
  assert.equal(name, 'Bash');
  const shell = agyShell(name, platform);
  return run({ tool_name: name, tool_input: toolInputOf(call), ...(shell ? { shell } : {}) }, extra);
};
const claude = (tool: 'Bash' | 'PowerShell', command: string, extra?: Extra) => run({ tool_name: tool, tool_input: { command } }, extra);

const REFUSED: [what: string, command: string, extra: Extra][] = [
  ['a worker root in Git Bash spelling', 'Compress-Archive -Path a -DestinationPath /v/ffw/tmp/ffa-3/a.zip', {}],
  ['a system temp folder', 'Set-Content -Path /tmp/a.txt -Value x', { other: false }],
  ["another worker's temp folder", `Set-Content -Path ${ROOT}\\tmp\\ffa-9\\a.txt -Value x`, { system: false }],
];
const SAFE = [
  'Compress-Archive -Path a -DestinationPath V:/ffw/tmp/ffa-3/a.zip',
  'Set-Content -Path "$env:TEMP\\a.txt" -Value x',
  `Set-Content -Path ${TEMP}\\a.txt -Value x`,
  'New-Item -ItemType Directory -Force -Path "$env:TEMP\\w1\\scripts"',
  'Get-Content -Tail 30 V:\\ffw\\daemon\\logs\\daemon.log',
  "bash -c 'cd V:/ffw/sandboxes/slot5 && git grep -n crosscheck tools/'",
  'bash V:/ffw/tmp/ffa-3/in_slot.sh cargo test',
  'git status; npm run typecheck',
];

for (const [what, command, extra] of REFUSED)
  test(`w11693: Gemini on Windows gets the PowerShell tool's refusal for ${what}`, async () => {
    const want = await claude('PowerShell', command, extra);
    assert.notEqual(want, '');
    assert.equal(await gemini(command, 'win32', extra), want);
  });

test('w11693: everyday commands of Gemini on Windows still run', async () => {
  for (const command of SAFE) {
    assert.equal(await claude('PowerShell', command), '', command);
    assert.equal(await gemini(command, 'win32'), '', command);
  }
});

test("w11693: Claude's Git Bash, and Gemini off Windows, keep the Bash reading", async () => {
  for (const command of ['ls /v/ffw/tmp/ffa-3', 'echo x > /tmp/a.txt']) {
    assert.equal(await claude('Bash', command), '', command);
    assert.equal(await gemini(command, 'linux'), '', command);
  }
});
