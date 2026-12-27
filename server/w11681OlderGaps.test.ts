import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { callReadings, toolInputOf, toolNameOf } from './agyQuery.ts';
import { checkShell, type ShellContext } from './guard.ts';
import { OWNER_ONLY_REPOS } from './githubAuthority.ts';

/** w11681: the folder a PowerShell command moves to or is started in, and the fields of a Gemini worker's shell call. */

const FF = 'https://github.com/Final-Factory/ff-factory.git';
const FFU = 'https://github.com/Final-Factory/ffu.git';
const REPOS: Record<string, string> = { 'V:/w/ff': FF, 'V:/w/my ff': FF, 'V:/w/ffu': FFU, 'V:/w/my ffu': FFU };
const ctx: ShellContext = {
  cwd: 'V:/w/ffu',
  gameRepos: ['https://github.com/example-org/example-game.git'],
  remotes: (dir) => {
    const url = REPOS[path.posix.normalize(dir.replace(/\\/g, '/')).replace(/\/$/, '')];
    return url ? new Map([['origin', url]]) : undefined;
  },
  remoteRefs: (_u, refs) => new Map([[refs[0], 'a'.repeat(40)]]),
  branch: () => 'feature',
  env: { TMPDIR: 'V:/w/tmp/ffa-1' },
  ownerOnly: OWNER_ONLY_REPOS,
  shell: 'PowerShell',
  session: '40ffdeed',
};
const passing = (cmds: string[]) => cmds.filter((c) => !checkShell(c, ctx));
const refused = (cmds: string[]) => cmds.filter((c) => checkShell(c, ctx));

/** Each command names its folder or repository as `@`: refused for the owner-only repository, allowed for ffu. */
const judgedByRepo = (cmds: string[]) => {
  assert.deepEqual(passing(cmds.map((c) => c.replaceAll('Final-Factory/@', 'Final-Factory/ff-factory').replaceAll('@', 'ff'))), []);
  assert.deepEqual(refused(cmds.map((c) => c.replaceAll('@', 'ffu'))), []);
};

test('w11681: a block is judged by the folder and repository in it, spaced or not', () => {
  judgedByRepo([
    'if(1){gh pr merge 5 -R Final-Factory/@}',
    'if(1){cd V:/w/@; ff-pr push}',
    'try{cd V:/w/@;ff-pr push}finally{cd V:/w/ffu}',
    'foreach($r in 1){git -C V:/w/@ push origin HEAD}',
    'Start-Job {cd V:/w/@; ff-pr push}',
    'Start-Job -ScriptBlock {gh pr merge 5 -R Final-Factory/@}',
    "& 'C:\\Program Files\\Git\\bin\\bash.exe' -lc 'git -C V:/w/@ push origin HEAD'",
    '& "C:/Program Files/Git/bin/bash.exe" -c "cd V:/w/@ && ff-pr push"',
  ]);
});

test('w11681: a move whose result is kept is still a move', () => {
  judgedByRepo(['$null = cd V:/w/@; ff-pr push', '$null=cd V:/w/@; ff-pr push', '$x = Set-Location V:/w/@ -PassThru; ff-pr push', '$a = $b = cd V:/w/@; ff-pr push', '[void](cd V:/w/@); ff-pr push']);
});

test('w11681: a program is judged in the folder it is started in', () => {
  judgedByRepo([
    'Start-Process git -WorkingDirectory V:/w/@ -ArgumentList push,origin,HEAD -Wait -NoNewWindow',
    "Start-Process git -ArgumentList 'push origin HEAD' -WorkingDirectory 'V:\\w\\my @'",
    "Start-Process -FilePath git -Wo V:/w/@ -Args 'push origin HEAD'",
    "Start-Process -FilePath git -WorkingDirectory:V:/w/@ -ArgumentList 'push origin HEAD'",
    'saps git -WorkingDirectory V:/w/@ -ArgumentList push,origin,HEAD',
    "Start-Process pwsh -WorkingDirectory V:/w/@ -ArgumentList '-c','ff-pr push'",
    "Start-Process pwsh -ArgumentList '-wd','V:/w/@','-c','ff-pr push'",
    'pwsh -wd V:/w/@ -c "ff-pr push"',
    'pwsh -NoProfile -wo V:/w/@ -Command "git push origin HEAD"',
    'Start-Job -WorkingDirectory V:/w/@ -ScriptBlock { ff-pr push }',
    'cmd /c "start /d V:\\w\\@ git push origin HEAD"',
  ]);
});

test('w11681: a folder that cannot be read refuses a push in it, and only a push', () => {
  assert.deepEqual(passing(['Start-Process git -WorkingDirectory $unknown -ArgumentList push,origin,HEAD', 'pwsh -wd $unknown -c "ff-pr push"', '$null = cd $unknown; ff-pr push']), []);
  assert.deepEqual(refused(['Start-Process notepad -WorkingDirectory $unknown', 'pwsh -wd $unknown -c "git log -1"', '$null = cd $unknown; git status']), []);
});

test('w11681: everyday PowerShell passes', () => {
  assert.deepEqual(
    refused([
      "$p = Start-Process -FilePath 'V:\\tools\\node\\node.exe' -ArgumentList 'server.js','--port','8080' -PassThru; $p.Id",
      'Start-Process notepad',
      'Start-Process pwsh -WorkingDirectory V:/w/ff -ArgumentList "-c","npm test"',
      'Start-Process git -WorkingDirectory V:/w/ff -ArgumentList "status"',
      'Start-Job -WorkingDirectory V:/w/ff { npm run typecheck } | Receive-Job -Wait',
      '$out = git push origin HEAD; $out',
      '$n = gh pr view 5 -R Final-Factory/ff-factory --json number',
      '$env:FOO = "cd V:/w/ff"; ff-pr push',
      'cmd /c "start /d V:\\w\\ff notepad"',
      '$x = @{ a = 1 }; git status',
    ]),
    [],
  );
});

test('w11681: a shell call is Bash whatever its title says; an MCP call keeps its name', () => {
  for (const title of ['mcp__machine__read_work', 'Run mcp_machine_read_work', 'mcp_machine_read_work', 'Read'])
    assert.equal(toolNameOf({ title, kind: 'execute', rawInput: { CommandLine: 'git status' } }, ['machine']), 'Bash');
  const mcp = { title: 'MCP Tool list_work', kind: 'execute', rawInput: { Arguments: { id: 'w1' }, ServerName: 'sandboxes', ToolName: 'list_work', command: 'MCP Tool list_work' } };
  assert.equal(toolNameOf(mcp, ['sandboxes']), 'mcp__sandboxes__list_work');
  assert.deepEqual(callReadings(mcp, '/w'), [{ name: 'mcp__sandboxes__list_work', input: { id: 'w1' }, cwd: '/w' }]);
  assert.equal(toolNameOf({ title: 'Run mcp_machine_read_work', kind: 'other' }, ['machine']), 'mcp__machine__read_work');
});

test('w11681: every command and folder a shell call carries is a reading of it', () => {
  const call = (rawInput: Record<string, unknown>) => ({ title: 'List', kind: 'execute', rawInput });
  const root = path.resolve('/w');
  const sub = path.join(root, 'sub');
  const readings = (rawInput: Record<string, unknown>) => callReadings(call(rawInput), root).map((r) => [r.input.command, r.cwd]);
  assert.deepEqual(readings({ CommandLine: 'ls', WaitMsBeforeAsync: 500, toolSummary: 'List' }), [['ls', root]], 'an ordinary live call has one');
  assert.deepEqual(readings({ CommandLine: 'a', command: 'a', Cwd: root }), [['a', root]]);
  assert.deepEqual(readings({ CommandLine: 'a', command: 'b', Cwd: 'sub' }), [['a', root], ['b', root], ['a', sub], ['b', sub]]);
  assert.deepEqual(readings({ command: 'git', args: ['push', 'a b'], working_directory: 'sub' }), [["git push 'a b'", root], ["git push 'a b'", sub]]);
  assert.deepEqual(readings({ command: 'git', arguments: ['push'] }), [['git push', root]]);
  assert.deepEqual(readings({ command: ['bash', '-c', "cd 'a b'"] }), [["bash -c \"cd 'a b'\"", root]]);
  assert.deepEqual(callReadings({ title: 'Run it', kind: 'other', rawInput: { command: 'ls' } }, root).map((r) => r.name), ['Run it', 'Bash']);
  assert.deepEqual(readings({ command: ['git', 'push'] }), [['git push', root]]);
  assert.equal(toolInputOf(call({ CommandLine: 'a', command: 'b' })).command, 'a', "agy's own field is the one shown");
  assert.equal(toolInputOf({ title: 'ls -la', kind: 'execute' }).command, 'ls -la');
  assert.deepEqual(callReadings({ title: 'Read', kind: 'read', rawInput: { file: 'a' } }, root), [{ name: 'Read', input: { file: 'a' }, cwd: root }]);
});

test('w11681: a call that names an MCP tool and carries a command is judged as both', () => {
  const names = (call: Record<string, unknown>) => callReadings(call, '/w', ['machine']).map((r) => r.name);
  const both = ['Bash', 'mcp__machine__steam_upload'];
  assert.deepEqual(names({ title: 'Run mcp_machine_steam_upload', kind: 'execute', rawInput: { command: 'ls -la' } }), both);
  assert.deepEqual(names({ title: 'x', kind: 'execute', rawInput: { ServerName: 'machine', ToolName: 'steam_upload', CommandLine: 'ls' } }), both);
  assert.deepEqual(names({ title: 'x', kind: 'execute', rawInput: { ServerName: 'machine', ToolName: 'steam_upload', command: 'ls -la' } }), both);
  for (const command of ['MCP Tool steam_upload', 'MCP Tool: steam_upload', 'Call steam_upload', 'machine/steam_upload', 'steam_upload', 'Run mcp_machine_steam_upload'])
    assert.deepEqual(names({ title: 'Run mcp_machine_steam_upload', kind: 'execute', rawInput: { ServerName: 'machine', ToolName: 'steam_upload', command } }), both.slice(1), 'a label is no command');
  assert.deepEqual(names({ title: 'Read', kind: 'read', rawInput: { CommandLine: 'ls' } }), ['Read', 'Bash']);
  assert.deepEqual(names({ title: 'Run mcp_machine_timed_run', kind: 'other', rawInput: { command: 'ls', dir: 'a' } }), ['mcp__machine__timed_run'], "an MCP tool's own argument is no shell command");
});

test('w11681: what the older readings refuse stays refused', () => {
  assert.deepEqual(
    passing([
      `cmd /c 'git -C "V:/w/my ff" push origin HEAD & echo \\"'`,
      '$null = sl V:/w/ff; saps Set-Location V:/w/ffu; ff-pr push',
      '$null = cd V:/w/ff; saps cd V:/w/ffu; git push origin HEAD',
    ]),
    [],
  );
});

test('w11681: a return, a titled window, its options and a started text are read', () => {
  judgedByRepo([
    'return Start-Process git -WorkingDirectory V:/w/@ -ArgumentList push,origin,HEAD',
    'return cd V:/w/@; ff-pr push',
    '$x = . cd V:/w/@; ff-pr push',
    'cmd /c start "my title" /d V:/w/@ git push origin HEAD',
    'cmd /c "start /affinity 1 /d V:\\w\\@ git push origin HEAD"',
    'cmd /c "start /wait/dV:\\w\\@ git push origin HEAD"',
    '$o=pwsh -c "cd V:/w/@; ff-pr push"',
    'pwsh -wd V:/w/@ -CommandWithArgs "ff-pr push"',
  ]);
  assert.deepEqual(refused(['Start-Job -WorkingDirectory $PWD { git push origin HEAD }', 'Start-Job -WorkingDirectory (Get-Location) { git push origin HEAD }', 'cmd /c "start /d %CD% git push origin HEAD"', 'echo pwsh -wd V:/w/ff -c "git status"']), []);
});

test('w11681: starts within starts are followed to a limit, and refused past it', () => {
  for (const [part, end] of [['start /d a ', 'git push'], ['cmd /c start /d a ', 'git push'], ['start ', 'git push'], ['pwsh -wd a -c ', 'git push']]) {
    assert.ok(checkShell(part.repeat(40) + end, ctx), part);
    checkShell(part.repeat(3000) + end, ctx);
  }
  checkShell(`${'$a = '.repeat(5000)}git status`, ctx);
  assert.deepEqual(refused(['cmd /c start pwsh -c "git status"']), []);
});

const inBash = (cmds: string[]) => cmds.filter((c) => checkShell(c, { ...ctx, shell: 'Bash' }));

test('w11721: a write is judged in the folder a shell returns to', () => {
  judgedByRepo([
    'cd V:/w/@; pushd V:/w/ffu; popd; ff-pr push',
    'pushd V:/w/@; pushd V:/w/ffu; popd; git push origin HEAD',
    'Set-Location V:/w/@; Push-Location V:/w/ffu; Pop-Location; ff-pr push',
    'Set-Location "V:/w/my @"; Push-Location V:/w/ffu; Pop-Location; git push origin HEAD',
    'cd V:/w/@; Push-Location V:/w/ffu -StackName a; Pop-Location -StackName a; ff-pr push',
  ]);
  const back = (r: string) => [`cd V:/w/${r} && pushd V:/w/ffu && popd && git push origin HEAD`, `cd V:/w/${r}; cd V:/w/ffu; cd -; ff-pr push`];
  assert.deepEqual(inBash(back('ff')), back('ff'));
  assert.deepEqual(inBash(['cd V:/w/ffu && pushd V:/w/ffu && popd && git push origin HEAD']), []);
});

test('w11721: a return to a folder that cannot be read refuses a write in it, and only a write', () => {
  assert.deepEqual(passing(['cd $X; pushd V:/w/ffu; popd; git push origin HEAD', 'cd $X; Push-Location V:/w/ffu; Pop-Location; ff-pr push']), []);
  assert.deepEqual(refused(['cd $X; pushd V:/w/ffu; popd; git status', 'pushd V:/w/ffu; git log -3; popd; git push origin HEAD', 'pushd V:/w/ff; git status; popd; git status']), []);
  assert.deepEqual(inBash(['pushd V:/w/ffu && git log -3 && popd && git push origin HEAD', 'pushd V:/w/ff && git log -3 && popd && git status']), []);
});

test('w11721: text fed to a shell is judged as its commands', () => {
  judgedByRepo([
    'echo "cd V:/w/@; ff-pr push" | pwsh',
    "'git push origin HEAD' | pwsh -WorkingDirectory V:/w/@",
    "'ff-pr push' | pwsh -NoProfile -wd V:/w/@ -Command -",
    'echo "cd V:/w/@ && git push origin HEAD" | bash',
  ]);
  assert.deepEqual(passing(["@('cd V:/w/ff','ff-pr push') | pwsh"]), []);
  assert.deepEqual(refused(["@('cd V:/w/ffu','ff-pr push') | pwsh"]), []);
  const fed = (r: string) => [`printf 'cd V:/w/${r}\\nff-pr push\\n' | bash -s`, `bash <<< "cd V:/w/${r}; ff-pr push"`, `echo "cd V:/w/${r}; ff-pr push" | tee log.txt | bash`];
  assert.deepEqual(inBash(fed('ff')), fed('ff'));
  assert.deepEqual(inBash(fed('ffu')), []);
});

test('w11721: text piped to any other program stays text', () => {
  const said = 'echo "cd V:/w/ff; ff-pr push"';
  assert.deepEqual(inBash([`${said} | tee notes.txt`, `${said} | grep push`, `${said} | python3 x.py`, `${said} | bash script.sh`, `${said} || bash`, 'echo "git status" | bash', 'cat notes.txt | bash']), []);
  assert.deepEqual(refused(["'git status' | pwsh -wd V:/w/ff", 'echo hello | pwsh -File a.ps1']), []);
});

test('w11721: long chains of returns and pipes are read to the end', () => {
  for (const c of [`echo "git status" ${'| cat '.repeat(2000)}| bash`, `${'pushd a; '.repeat(500)}${'popd; '.repeat(500)}`, `echo "git status" ${'| bash '.repeat(500)}`]) assert.deepEqual([...inBash([c]), ...refused([c])], []);
});
