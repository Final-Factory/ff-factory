import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkShell, sandboxGuard, type ShellContext } from './guard.ts';
import { OWNER_ONLY_REPOS } from './githubAuthority.ts';

// w11588: the repo guard (w8934, docs/github-authority.md) reads a PowerShell command by PowerShell's rules.
const FF = 'https://github.com/Final-Factory/ff-factory.git';
const FFU = 'https://github.com/Final-Factory/ffu.git';
const CWD = 'V:\\ffw\\sandboxes\\agent-work\\agent28';
const norm = (d: string) => {
  const out: string[] = [];
  for (const p of d.replace(/\\/g, '/').toLowerCase().split('/')) {
    if (p === '..') out.pop();
    else if (p && p !== '.') out.push(p);
  }
  return out.join('/');
};
const REPOS: Record<string, string> = {
  'v:/ffw/sandboxes/agent-work/agent28/ffu': FFU,
  'v:/ffw/tmp/ffa-1/ffu-merge': FFU,
  'v:/ffw/tmp/ffa-1': FFU,
  'v:/ffw/ff': FF,
  'v:/ffw/tmp/ffa-1/ff': FF,
  'c:/game': FFU,
  'v:/c/game': FF,
};
const remotes = (dir: string) => (REPOS[norm(dir)] ? new Map([['origin', REPOS[norm(dir)]]]) : undefined);
const env = { TEMP: 'V:\\ffw\\tmp\\ffa-1', TMPDIR: 'V:\\ffw\\tmp\\ffa-1', USERPROFILE: 'V:\\ffw' };
const ctx = (o: Partial<ShellContext> = {}): ShellContext => ({ cwd: CWD, gameRepos: ['https://github.com/example-org/example-game.git'], remotes, branch: () => 'feature', env, ownerOnly: OWNER_ONLY_REPOS, ...o });
const ps = (cmd: string, cwd = CWD) => checkShell(cmd, ctx({ cwd, shell: 'PowerShell' }));
const bash = (cmd: string, cwd = CWD) => checkShell(cmd, ctx({ cwd }));
const FF_DIR = 'V:\\ffw\\ff';
const GAME = `${CWD}\\ffu`;

const passes = (cmds: string[], run: (c: string) => string | undefined) => assert.deepEqual(cmds.map((c) => [c, run(c)]).filter(([, r]) => r), []);
const refuses = (cmds: string[], run: (c: string) => string | undefined) => assert.deepEqual(cmds.filter((c) => !/w8934/.test(run(c) ?? '')), []);

test('w11588 refusal 1: cd to a drive-letter path, then ff-pr merge', () => {
  passes(
    [
      `cd ${GAME}; ff-pr merge 3675`,
      `cd "${GAME}"; ff-pr merge 3675`,
      `cd '${GAME}'\r\nff-pr merge 3675`,
      `Set-Location -LiteralPath ${GAME}; ff-pr push`,
      'cd ffu; ff-pr merge 3675',
      'cd .\\ffu; ff-pr merge 3675',
      `git -C ${GAME} push origin feature`,
      `git -C "${GAME}" status; cd ${GAME}; git push origin feature`,
      `$env:FOO = '1'; cd ${GAME}; gh pr merge 3675 --squash`,
      `cd ${GAME}; git commit -m "cd into the repo first"; ff-pr push`,
      `cd ${GAME}; $r = gh pr merge 3675 --squash`,
    ],
    ps,
  );
});

test('w11588 refusal 2: $env:NAME comes from the session environment', () => {
  passes(['cd $env:TEMP\\ffu-merge; ff-pr merge 3675', 'cd "$env:TEMP\\ffu-merge"; ff-pr merge 3675', 'cd ${env:TEMP}\\ffu-merge; ff-pr merge 3675', 'git -C $env:TEMP\\ffu-merge push origin feature', 'cd ~\\tmp\\ffa-1\\ffu-merge; ff-pr merge 3675'], ps);
  refuses(
    [
      'cd $env:NOPE\\ffu-merge; ff-pr merge 1',
      "cd '$env:TEMP\\ffu-merge'; ff-pr merge 1",
      'cd $env:TEMP\\ff; ff-pr merge 1',
      // The variable is changed by the command itself.
      "$env:TEMP = 'V:\\other'; cd $env:TEMP\\ffu-merge; ff-pr merge 1",
      "$env:TEMP = 'V:\\ffw\\ff'; cd $env:TEMP; ff-pr merge 1",
      "${env:TEMP} = 'V:\\ffw\\ff'; cd $env:TEMP; ff-pr merge 1",
      'Set-Item env:TEMP V:\\ffw\\ff; cd $env:TEMP; ff-pr merge 1',
      "[Environment]::SetEnvironmentVariable('TEMP', 'V:\\ffw\\ff'); cd $env:TEMP; ff-pr merge 1",
      // A plain $NAME is PowerShell's own variable, never the environment's.
      "$TMPDIR = 'V:\\ffw\\ff'; cd $TMPDIR; ff-pr merge 1",
      'cd $dir; ff-pr merge 1',
    ],
    ps,
  );
});

test('w11588 refusal 3: gh api on a literal owner/repo with a variable later in the path', () => {
  const ok = [
    'gh api repos/Final-Factory/ffu/contents/$f?ref=436c46ff6',
    'gh api "repos/Final-Factory/ffu/contents/$f?ref=436c46ff6" --jq .sha',
    'gh api /repos/Final-Factory/ffu/contents/$f -H "Accept: application/vnd.github.raw" > $out',
  ];
  passes([...ok, 'foreach ($f in "a.rs","b.rs") { gh api repos/Final-Factory/ffu/contents/$f?ref=436c46ff6 }', '$r = gh api repos/Final-Factory/ffu/contents/$f'], ps);
  // Bash splits an unquoted variable into words, and one could be `-X PUT`, so there the endpoint is quoted.
  passes(
    [
      'gh api "repos/Final-Factory/ffu/contents/$f?ref=436c46ff6"',
      'for f in a b; do gh api "repos/Final-Factory/ffu/contents/${f}" --jq \'.sha\'; done',
      'gh api "/repos/Final-Factory/ffu/contents/$f" -H "Accept: application/vnd.github.raw" > "$out"',
    ],
    bash,
  );
  refuses(
    [
      'gh api repos/Final-Factory/ffu/contents/$f',
      'gh api "repos/Final-Factory/ffu/a/$f"; gh api repos/Final-Factory/ffu/a/$f',
      'bash -c "gh api "repos/Final-Factory/ffu/a/$f""',
      'echo \\"; gh api "repos/Final-Factory/ffu/a/$f"; echo "',
      "echo '\"'; echo \"x; gh api \"repos/Final-Factory/ffu/a/$f\"\"",
    ],
    bash,
  );
  const bad = [
    'gh api repos/$o/ffu/contents/x',
    'gh api repos/Final-Factory/$r/contents/x',
    'gh api repos/Final-Factory/ffu$r/contents/x',
    'gh api repos/$r/contents/x',
    'gh api $p',
    'gh api repos/Final-Factory/ffu/../ff-factory/contents/$f',
    'gh api repos/Final-Factory/ffu/%2e%2e/ff-factory/contents/$f',
    'gh api repos/../repos/Final-Factory/$f',
    'gh api -X PUT repos/$(echo Final-Factory)/ff-factory/pulls/5/merge',
    'gh api -X PUT repos/Final-Factory/$(echo ff-factory)/pulls/5/merge',
    'gh api -X PUT repos/Final-Factory/$r/pulls/5/merge',
    // The variable may hold `..`, or more arguments.
    "$p = '../../ff-factory/pulls/5/merge'; gh api -X PUT repos/Final-Factory/ffu/$p",
    "p='../../ff-factory/pulls/5/merge'; gh api -X PUT repos/Final-Factory/ffu/$p",
    'gh api repos/Final-Factory/ffu/$p -f base=main',
    'gh api repos/Final-Factory/ffu/$p $more',
    'gh api repos/Final-Factory/ffu/$p @more',
    'gh api repos/Final-Factory/ffu/$p --method=$m',
    'gh api repos/Final-Factory/ffu/$p -X $m',
    'gh api -X PUT repos/Final-Factory/ff-factory/$p',
    'gh api repos/Final-Factory/ffu/contents/$f; gh pr merge 5 -R Final-Factory/ff-factory',
    'gh api repos/Final-Factory/ffu/contents/$f && gh api -X PUT repos/Final-Factory/ff-factory/pulls/5/merge',
  ];
  refuses(bad, ps);
  refuses(bad, bash);
  refuses(["f='../../ff-factory/pulls/5/merge -X PUT'; gh api repos/Final-Factory/ffu/$f"], bash);
});

test('w11588: PowerShell commands that reach FF Factory, or cannot be read, are still refused', () => {
  refuses(
    [
      `cd ${FF_DIR}; ff-pr merge 5`,
      `cd ${GAME}\\..\\..\\..\\..\\ff; ff-pr merge 5`,
      `git -C ${FF_DIR} push origin x`,
      `git -C ${GAME} -C ..\\..\\..\\..\\ff push origin x`,
      `cd ${GAME}; ff-pr merge 1; cd ${FF_DIR}; ff-pr merge 5`,
      `cd ${GAME}; gh pr merge 5 -R Final-Factory/ff-factory`,
      `cd ${GAME}; git push https://github.com/Final-Factory/ff-factory.git x`,
      `cd ${GAME}; C:\\tools\\gh.exe pr merge 5 -R Final-Factory/ff-factory`,
      'cd V:\\nowhere; ff-pr merge 5',
      'cd V:ffu; ff-pr merge 5',
      'cd \\\\host\\share; ff-pr merge 5',
      'cd /c/game; ff-pr merge 5',
      'cd $(Get-Dir); ff-pr merge 5',
    ],
    ps,
  );
  // Started in an FF Factory clone: a cd that does not run, or does not last, must not count as leaving it.
  refuses(
    [
      `if ($false) { cd ${GAME} }; ff-pr merge 5`,
      `if($false){cd ${GAME}}; ff-pr merge 5`,
      `$false && cd ${GAME}; ff-pr merge 5`,
      `$true || cd ${GAME}; ff-pr merge 5`,
      `cd ${GAME} & ff-pr merge 5`,
      `powershell -c "cd ${GAME}"; ff-pr merge 5`,
      `cmd /c "cd ${GAME}"; ff-pr merge 5`,
      `Start-Job { cd ${GAME} }; ff-pr merge 5`,
      `<#\ncd ${GAME}\n#>\nff-pr merge 5`,
      `$x = @'\ncd ${GAME}\n'@\nff-pr merge 5`,
      `$x = '\ncd ${GAME}\n'\nff-pr merge 5`,
      `echo \`\ncd ${GAME}\nff-pr merge 5`,
      `echo a,\ncd ${GAME}\nff-pr merge 5`,
      `cmd --% /c echo ; cd ${GAME}\nff-pr merge 5`,
      `Push-Location ${GAME}; Pop-Location; ff-pr merge 5`,
      `Set-Alias cd echo; cd ${GAME}; ff-pr merge 5`,
      `function cd {}; cd ${GAME}; ff-pr merge 5`,
      `# x\rcd ${GAME}\nff-pr merge 5`,
    ],
    (c) => ps(c, FF_DIR),
  );
  // Back into FF Factory's clone by a spelling the plain form does not cover.
  refuses(
    [`cd ${GAME}; . cd ${FF_DIR}; ff-pr merge 5`, `cd ${GAME}; if($true){cd ${FF_DIR}}; ff-pr merge 5`, `cd ${GAME}; c\`d ${FF_DIR}; ff-pr merge 5`, `cd ${GAME}; c'd' ${FF_DIR}; ff-pr merge 5`, `cd ${GAME}; bash -c "cd V:/ffw/ff && ff-pr merge 5"`],
    ps,
  );
  // What else aims git and gh elsewhere, in PowerShell's spelling. All passed before w11588.
  refuses(
    [
      `$env:GH_REPO = 'Final-Factory/ff-factory'; cd ${GAME}; gh pr merge 5`,
      `$env:GH_REPO='Final-Factory/ff-factory'; cd ${GAME}; gh pr merge 5`,
      `$env:GH_REPO = $x; cd ${GAME}; gh pr merge 5`,
      `Set-Item env:GH_REPO Final-Factory/ff-factory; cd ${GAME}; gh pr merge 5`,
      `$env:GIT_DIR = 'V:\\ffw\\ff\\.git'; cd ${GAME}; git push origin x`,
      `$env:GIT_DIR = 'V:\\ffw\\ff\\.git'; cd ${GAME}; ff-pr merge 5`,
      `cd ${GAME}; gh pr merge 5 \`\n -R Final-Factory/ff-factory`,
      `cd ${GAME}; g\`h pr merge 5 -R Final-Factory/ff-factory`,
      `cd ${GAME}; echo x # \`\ngh pr merge 5 -R Final-Factory/ff-factory`,
      `cd ${GAME}\nx\rgh pr merge 5 -R Final-Factory/ff-factory`,
      `cd ${GAME}; & 'c' ${FF_DIR}; ff-pr merge 5`,
      `cd ${GAME}; $r = gh pr merge 5 -R Final-Factory/ff-factory`,
      `cd ${GAME}; git commit -m @'\n'@; gh pr merge 5 -R Final-Factory/ff-factory\n'@`,
      `cd ${GAME}; git commit -m "a\u201d; gh pr merge 5 -R Final-Factory/ff-factory; echo "b"`,
    ],
    ps,
  );
  passes([`$env:GH_REPO = 'Final-Factory/ffu'; cd ${GAME}; gh pr merge 5`, `cd ${GAME}\ngit add .\ncd ${GAME}\\\nff-pr push`, `cd ${GAME}; git commit -m @'\ngh pr merge 5 -R Final-Factory/ff-factory\n'@\nff-pr push`], ps);
  // PowerShell ends a string at \", so what follows runs.
  refuses(['git commit -m "a\\"; gh pr merge 5 -R Final-Factory/ff-factory; echo "b"'], ps);
});

test('w11588: Bash keeps its own rules, and the refusal names the plain form', () => {
  refuses([`cd ${GAME}; ff-pr merge 3675`, 'cd $env:TEMP\\ffu-merge; ff-pr merge 3675'], bash);
  passes(['cd $TMPDIR/ffu-merge && ff-pr merge 3675'], bash);
  for (const why of [ps('cd $dir; ff-pr merge 1'), bash('cd $dir; ff-pr merge 1')]) assert.match(why ?? '', /`cd <full path of the clone>; ff-pr merge <N>`.*not a way around/s);
  passes(['n=5; gh api -X PUT repos/Final-Factory/ffu/pulls/$n/merge'], bash);
  assert.match(ps('gh api repos/$o/ffu/contents/x') ?? '',/repos\/<owner>\/<repo>/);
  assert.doesNotMatch(ps(`cd ${FF_DIR}; ff-pr merge 5`) ?? '', /not a way around/, 'no retry is offered for FF Factory itself');
});

test('w11588: sandboxGuard tells the check which shell runs the command', async () => {
  const g = sandboxGuard({ sandboxId: 'agent28', sandboxPath: CWD, protectedPaths: [], gameRepos: [], remotes, env, ownerOnlyRepos: OWNER_ONLY_REPOS });
  const decide = async (tool_name: string, command: string) =>
    ((await g({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd: CWD, session_id: 's', transcript_path: '', tool_use_id: 't' } as never, 't', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision ?? 'allow';
  assert.equal(await decide('PowerShell', `cd ${GAME}; ff-pr merge 3675`), 'allow');
  assert.equal(await decide('PowerShell', `cd ${FF_DIR}; ff-pr merge 5`), 'deny');
  assert.equal(await decide('Bash', `cd ${GAME}; ff-pr merge 3675`), 'deny');
});
