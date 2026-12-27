import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { checkShell, checkShellAsync, type ShellContext } from './guard.ts';
import { failClosed } from './failClosed.ts';
import { fanOutRefusal, scriptsOf } from './ghFanOut.ts';
import { OWNER_ONLY_REPOS } from './githubAuthority.ts';
import { FROM_INPUT, OUTPUT, shellSteps } from './shellSteps.ts';

const REPOS: Record<string, string> = {
  'V:/w/ff': 'https://github.com/Final-Factory/ff-factory.git',
  'V:/w/my ff': 'https://github.com/Final-Factory/ff-factory.git',
  'V:/w/ffu': 'https://github.com/Final-Factory/ffu.git',
  'V:/w/my ffu': 'https://github.com/Final-Factory/ffu.git',
};
const ctx = (o: Partial<ShellContext> = {}): ShellContext => ({
  cwd: 'V:/w/ffu',
  gameRepos: ['https://github.com/example-org/example-game.git'],
  remotes: (dir) => {
    const url = REPOS[path.posix.normalize(dir.replace(/\\/g, '/'))];
    return url ? new Map([['origin', url]]) : undefined;
  },
  remoteRefs: (_u, refs) => new Map([[refs[0], 'a'.repeat(40)]]),
  branch: () => 'feature',
  env: { TMPDIR: 'V:/w/tmp/ffa-1' },
  ownerOnly: OWNER_ONLY_REPOS,
  shell: 'Bash',
  session: '40ffdeed',
  ...o,
});
const PS = { shell: 'PowerShell' } as const;
const passes = (cmds: string[], o: Partial<ShellContext> = {}) => assert.deepEqual(cmds.map((c) => [c, checkShell(c, ctx(o))]).filter(([, r]) => r), []);
const refuses = (cmds: string[], o: Partial<ShellContext> = {}) => assert.deepEqual(cmds.filter((c) => !checkShell(c, ctx(o))), []);

test('w11665 item 1: a command over several lines is one command', () => {
  refuses(['git push origin \\\n  --delete master', 'git push \\\n origin \\\n :main', 'gh api -X PATCH \\\n  repos/Final-Factory/ff-factory/pulls/5 -f title=x', 'gh pr merge 5 \\\n  -R Final-Factory/ff-factory --squash', 'git pu\\\nsh origin --delete master']);
  refuses(['git push origin `\n  --delete master', 'gh api -X PATCH `\n  repos/Final-Factory/ff-factory/pulls/5 -f title=x'], PS);
  passes(['git push \\\n  -u origin \\\n  w1-feature', 'gh pr create \\\n  --base master \\\n  --title "a b" \\\n  --body-file x.md', 'gh pr merge 5 \\\n  -R Final-Factory/ffu --squash', 'echo a \\\n  b\ngit status']);
  passes(['git push -u origin `\n  w1-feature', 'gh pr merge 5 `\n  -R Final-Factory/ffu --squash'], PS);
});

test('w11665 item 2: a command with more lookups than the check reads is refused, not thrown', async () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `git -C V:/w/d${i} push origin w1-x`).join('\n');
  for (const o of [{}, PS]) {
    assert.match((await checkShellAsync(many(130), ctx({ ...o, remotes: async () => new Map([['origin', REPOS['V:/w/ffu']]]) }))) ?? '', /Split it into several commands/);
    assert.equal(await checkShellAsync(many(3), ctx({ ...o, remotes: async () => new Map([['origin', REPOS['V:/w/ffu']]]) })), undefined);
  }
});

test('w11665 item 3: a folder with a space in its name is judged by its whole path', () => {
  refuses(['git -C "V:/w/my ffu" push origin --delete master', 'cd "V:/w/my ff" && git push origin HEAD:main', 'cd "V:/w/my ff" && gh pr merge 5 --squash', 'cd "V:/w/my ff" && ff-pr merge']);
  refuses(['git -C "V:/w/my ffu" push origin --delete master', 'Set-Location "V:/w/my ff"; gh pr merge 5 --squash'], PS);
  refuses(['git -C "V:\\w\\my ffu" push origin --delete master'], PS);
  passes(['git -C "V:\\w\\my ffu" push origin HEAD', 'Set-Location "V:\\w\\my ffu"; git push origin HEAD'], PS);
  passes(['git -C "V:/w/my ffu" push origin w1-x', 'cd "V:/w/my ffu" && git push origin w1-x', 'cd "V:/w/my ffu" && gh pr merge 5 --squash', 'cd "V:/w/my ffu" && ff-pr merge', 'git -C "V:/w/my ffu" status']);
  passes(['git -C "V:/w/my ffu" push origin w1-x', 'Set-Location "V:/w/my ffu"; gh pr merge 5 --squash'], PS);
});

test('w11665 item 4: a variable that may add a flag beside a named repository', () => {
  refuses(['gh pr edit 5 -R Final-Factory/ffu $X --title y', 'gh pr comment 5 -R Final-Factory/ffu $X --body y', 'gh pr edit 5 -R Final-Factory/ffu "$X" --title y']);
  refuses(['gh pr edit 5 -R Final-Factory/ffu @X --title y'], PS);
  refuses(['gh pr create -R Final-Factory/ffu $ARGS --title y', 'gh issue create -R Final-Factory/ffu $ARGS']);
  const several = ['gh release upload v1 "$TMPDIR/a.zip" "$TMPDIR/b.zip" -R Final-Factory/ffu', 'gh release create v1 "$TMPDIR/a.zip" -R Final-Factory/ffu --title v1', 'gh issue edit 5 6 "$N" -R Final-Factory/ffu --add-label bug'];
  passes(several);
  passes(several, PS);
  passes(['N=5; gh pr edit $N -R Final-Factory/ffu --title y', 'gh pr edit 5 -R Final-Factory/ffu --title "$T" --body-file "$TMPDIR/b.md"', 'gh pr merge $N -R Final-Factory/ffu --squash --match-head-commit $SHA']);
  passes(['gh pr edit 5 -R Final-Factory/ffu --title "$T"', 'gh pr edit $n -R Final-Factory/ffu --title y'], PS);
});

test('w11665 item 5: an api call is judged by its own path and method', () => {
  const bad = [
    'gh api -H "X-Note: repos/Final-Factory/ffu/pulls/5" -X PATCH repos/Final-Factory/ff-factory/pulls/5 -f title=x',
    'gh api -X PATCH repos/Final-Factory/ff-factory/pulls/5 -f title="see repos/Final-Factory/ffu/pulls/5"',
    'gh api -H "X-HTTP-Method-Override: PATCH" repos/Final-Factory/ff-factory/pulls/5',
    'gh api -X PATCH repos/Final-Factory/ffu/../ff-factory/pulls/5 -f title=x',
    'gh api -X PATCH repos/Final-Factory/ffu/%2e%2e/ff-factory/pulls/5 -f title=x',
    'gh api -X PATCH https://API.GITHUB.COM/repos/Final-Factory/ff-factory/pulls/5 -f title=x',
    'gh api -X PATCH "repos/Final-Factory/ff-factory/pulls/5%3Fa=repos/Final-Factory/ffu" -f title=x',
    'gh api -X PATCH repos/{owner}/ff-factory/pulls/5 -f title=x',
  ];
  refuses(bad);
  refuses(bad, PS);
  const good = [
    'gh api -H "Accept: application/vnd.github.raw" repos/Final-Factory/ff-factory/contents/x',
    'gh api -X PATCH repos/Final-Factory/ffu/pulls/5 -f title="see repos/Final-Factory/ff-factory/pulls/5"',
    'gh api repos/Final-Factory/ff-factory/compare/main...w1-x --jq .status',
    'gh api repos/Final-Factory/ff-factory/pulls/5 --jq .title',
    'gh api repos/Final-Factory/ff-factory/pulls/5 > "$TMPDIR/pr.json"',
    "gh api repos/Final-Factory/ff-factory/pulls/5 --jq '. as $x | $x.title'",
  ];
  passes(good);
  passes(good, PS);
});

test('w11665 item 6: a push whose branches come from its input', () => {
  refuses(['echo rescue/x | xargs git push origin --delete', 'cat list.txt | xargs -n1 git push origin --delete', 'cat list.txt | xargs -I{} git push origin --delete {}', 'cat list.txt | parallel git push origin --delete']);
  refuses(['-r', '-t', '-0', '-d "\\n"', '-P 1', '--max-args 1', '--'].map((o) => `cat list.txt | xargs ${o} git push origin --delete`));
  refuses(['cat list.txt | xargs /usr/bin/git push origin --delete', 'cat list.txt | xargs -I{} sh -c "git push origin {}"']);
  refuses(['Get-Content list.txt | ForEach-Object { git push origin --delete $_ }'], PS);
  passes(['ls | xargs git add', 'git push origin --delete w1-feature', 'echo a b | xargs -n1 echo', 'git ls-files -m | xargs git diff --']);
  passes(['git push origin --delete w1-feature', 'Get-Content list.txt | ForEach-Object { git show $_ }'], PS);
});

test('w11665 item 7: ending leftovers is for the own session', () => {
  refuses(['FF_SESSION_ID=deadbeef ff-leftovers end', 'export FF_SESSION_ID=deadbeef; ff-leftovers end', 'env FF_SESSION_ID=deadbeef ff-leftovers end']);
  refuses(['for FF_SESSION_ID in deadbeef; do export FF_SESSION_ID; ff-leftovers end; done']);
  refuses(['$env:FF_SESSION_ID = "deadbeef"; ff-leftovers end'], PS);
  passes(['ff-leftovers end', 'ff-leftovers list && ff-leftovers end', 'FF_SESSION_ID=40ffdeed ff-leftovers end', 'FF_SESSION_ID=deadbeef ff-leftovers list']);
  passes(['ff-leftovers end', '$env:FF_SESSION_ID = "40ffdeed"; ff-leftovers end'], PS);
});

test('w11665 item 8: a file a command only names is no script it runs', () => {
  const outer: Record<string, string> = {
    'count.py': 'import sys\nprint(len(open(sys.argv[1]).read()))',
    'log.py': 'import sys, subprocess, os\nprint(os.path.join("a", "b"), subprocess.run(["git", "log", sys.argv[1]]))',
    'a.mjs': 'import fs from "node:fs";\nconst m = /x/.exec(fs.readFileSync(process.argv[2], "utf8"));',
    'fixed.py': 'import subprocess\nsubprocess.run(["make"])',
    'path.py': 'import runpy, sys\nrunpy.run_path(sys.argv[1])',
    'sub.py': 'import subprocess, sys\nsubprocess.run([sys.executable, *sys.argv[1:]])',
    'named.py': 'import subprocess, sys\nsubprocess.run(["python3", sys.argv[1]])',
    'load.mjs': 'await import(process.argv[2]);',
    'spawn.mjs': 'import { spawnSync } from "node:child_process";\nspawnSync(process.execPath, process.argv.slice(2));',
    'text.py': 'import os, sys\nos.system("echo start; python3 " + sys.argv[1])',
    'piped.py': 'import os, sys\nos.system("cat " + sys.argv[1] + " | python3")',
    'alias.py': 'import subprocess as s, sys\ns.run([sys.executable, sys.argv[1]])',
    'alias.mjs': 'import * as child from "node:child_process";\nchild.spawn(process.execPath, process.argv.slice(2));',
    'viahelper.py': 'import sys\nfrom helper import launch\nlaunch(sys.argv[1])',
    'helper.py': 'import subprocess, sys\ndef launch(f):\n  subprocess.run([sys.executable, f])',
    'viahelper.mjs': 'import { launch } from "./helper.mjs";\nlaunch(process.argv[2]);',
    'helper.mjs': 'import { fork } from "node:child_process";\nexport const launch = (f) => fork(f);',
    'pkghelper.py': 'import sys\nfrom pkg import helper\nhelper.launch(sys.argv[1])',
    'extless.mjs': 'import { launch } from "./tshelper";\nlaunch(process.argv[2]);',
    'tshelper.ts': 'import { fork } from "node:child_process";\nexport const launch = (f: string) => fork(f);',
    'manyimports.py': `${Array.from({ length: 30 }, (_, i) => `import std${i}`).join('\n')}\nimport sys\nfrom helper import launch\nlaunch(sys.argv[1])`,
    'regex.py': 'import re, sys\ndef run(p): return len(re.compile("x").findall(open(p).read()))\nrun(sys.argv[1])',
    'with.sh': 'set -e\n"$@"',
    'known.py': 'import subprocess\ndef root(): return subprocess.run(["git", "rev-parse"])',
    'beside.py': 'import asyncio, sys\nfrom lib import known\nasyncio.create_subprocess_exec(sys.executable, sys.argv[1])',
    'known.mjs': 'import { spawnSync } from "node:child_process";\nexport const root = () => spawnSync("git", ["rev-parse"]);',
    'beside.mjs': 'import * as child from "node:child_process";\nimport { root } from "./known.mjs";\nchild.spawnSync("python3", process.argv.slice(2));',
    'reader.py': 'import sys\nfrom lib import known\nprint(open(sys.argv[1]).read())',
    'handson.py': 'import subprocess\nfrom subprocess import run\ndef root(): return subprocess.run(["git", "rev-parse"])',
    'reexp.py': 'import sys\nfrom handson import run\nrun([sys.executable, sys.argv[1]])',
    'handson.mjs': 'import { spawnSync } from "node:child_process";\nexport { spawnSync } from "node:child_process";\nexport const root = () => spawnSync("git", ["rev-parse"]);',
    'reexp.mjs': 'import { spawnSync } from "./handson.mjs";\nspawnSync(process.execPath, process.argv.slice(2));',
    'later.mjs': 'const { launch } = await import("./helper.mjs");\nlaunch(process.argv[2]);',
    'tryimp.py': 'import sys\ntry: from helper import launch\nexcept ImportError: pass\nlaunch(sys.argv[1])',
  };
  const awkRuns = ['system("cd " $1 " && python3 jobs.py")', 'system("echo (" $1 "); python3 jobs.py " $1)', 'system(sprintf("python3 jobs.py %s", $1))', 'system("timeout " $2 " python3 jobs.py " $1)', 'print $1 | "python3 jobs.py"', '"python3 jobs.py" | getline x'];
  const awkReads = ['print "see jobs.py", $1', 'system("wc -l " $1); n = "jobs.py"', 'print $1 | "sort -u"', 'if (/a|b/ || $1 == "jobs.py") n++'];
  const read = (f: string) => (/guard\.ts$|jobs\.py$/.test(f) ? 'await Promise.all(xs.map((x) => run(["gh", "api", x])))' : outer[path.posix.basename(f)]);
  const runners = [...['text.py', 'piped.py', 'alias.py', 'viahelper.py', 'pkghelper.py', 'manyimports.py'].map((f) => `python3 ${f} jobs.py`), 'node alias.mjs jobs.py', 'node viahelper.mjs jobs.py', 'node extless.mjs jobs.py', 'python3 -c "import sys; from helper import launch; launch(sys.argv[1])" jobs.py', `awk 'BEGIN { system("python3 jobs.py") }'`, 'python3 path.py jobs.py', 'python3 sub.py jobs.py', 'python3 named.py --file=jobs.py', 'node load.mjs jobs.py', 'node spawn.mjs jobs.py', 'bash with.sh jobs.py', 'python3 - jobs.py < path.py', "python3 - jobs.py <<'E'\nimport runpy, sys\nrunpy.run_path(sys.argv[1])\nE", 'python3 unread.py jobs.py', 'python3 sub.py "python3 jobs.py"', `bash -c 'python3 "$0"' jobs.py`];
  runners.push('python3 reexp.py jobs.py', 'node reexp.mjs jobs.py', 'python3 tryimp.py jobs.py', 'node later.mjs jobs.py');
  awkRuns.push('system("./jobs.py " $1)', 'print $1 | "timeout 60 ./jobs.py " $1', 'system("uv run jobs.py " $1)', 'print $1 | ("python3 jobs.py " $1)', 'print $1 | "python3 " "jobs.py"', 'if (/"/) while (("python3 jobs.py" | getline l) > 0) print l', 'system(sprintf("python3 jobs.py %s", substr($1, 2)))', 'system(sprintf("python3 jobs.py (%s)", $1))', 'system("cd " substr($1, index($1, "/")) " && python3 jobs.py")', 'if (/"/) print $1 | "python3 jobs.py"', 'print "python3 jobs.py" | "sh"');
  awkReads.push('if (/x/ || /y/) print "usage: python3 jobs.py <id>"', 'if ($1 == "server/guard.ts") print $2 | "sort -u"', '"date +%s" | getline d; if ($1 == "server/guard.ts") print d', 'print $1, "server/guard.ts" | "sort"', 'print "server/guard.ts" | "cat 1>&2"');
  for (const c of [...runners, 'python3 beside.py jobs.py', 'node beside.mjs jobs.py', ...awkRuns.map((a) => `awk '{ ${a} }' dirs.txt`)]) assert.ok(fanOutRefusal(c, {}, '/w', read), c);
  for (const c of ['python3 reader.py jobs.py', ...awkReads.map((a) => `awk '{ ${a} }' count.py`)]) assert.equal(fanOutRefusal(c, {}, '/w', read), undefined, c);
  for (const c of ['node -e "1" server/guard.ts', 'python3 count.py server/guard.ts', 'python3 log.py server/guard.ts', 'python3 regex.py server/guard.ts', './count.sh server/guard.ts', `awk '/from "jobs.py"/ { print NR }' count.py`, 'node a.mjs server/guard.ts', 'python3 fixed.py jobs.py', 'python3 - jobs.py < count.py', "python3 - server/guard.ts <<'E'\nimport sys\nprint(open(sys.argv[1]).read())\nE",'node --check a.mjs; grep -n x server/guard.ts', 'echo "node server/guard.ts"']) {
    assert.equal(fanOutRefusal(c, {}, '/w', read), undefined, c);
  }
  for (const c of ['python3 jobs.py', 'python3 -u jobs.py a.ts', 'node --import ./guard.ts x.mjs', 'bash -c "python3 jobs.py"']) assert.ok(fanOutRefusal(c, {}, '/w', read), c);
  for (const c of ['cat jobs.py | python3', 'python3 < jobs.py', 'python3 - < jobs.py', 'uv run jobs.py', 'timeout 60 python3 jobs.py']) assert.ok(fanOutRefusal(c, {}, '/w', read), c);
  assert.deepEqual(scriptsOf('python3 a.py b.py && node --test c.test.ts d.test.ts'), ['a.py', 'c.test.ts', 'd.test.ts']);
});

test('w11665: shellSteps reads a command as the shell would', () => {
  const words = (c: string, s?: 'PowerShell') => shellSteps(c, s)?.filter((x) => !x.scope).map((x) => x.words);
  assert.deepEqual(words('cd "a b" && git  push \\\n o'), [['cd', 'a b'], ['git', 'push', 'o']]);
  assert.deepEqual(words("cat <<'E'\ngit push\nE\necho x"), [['cat'], ['echo', 'x']]);
  assert.deepEqual(words('echo "$(git status)"'), [['git', 'status'], ['echo', OUTPUT]]);
  assert.ok(words('bash -c "git push o"')?.some((w) => w.join(' ') === 'git push o'));
  assert.ok(words('ls | xargs git push')?.some((w) => w.includes(FROM_INPUT)));
  assert.deepEqual(words("Set-Location 'a b'; git push `\n o", 'PowerShell'), [['Set-Location', 'a b'], ['git', 'push', 'o']]);
  assert.equal(shellSteps('echo "open'), undefined);
});

test('w11665: a check that breaks refuses the call, names the way back and logs no command', async () => {
  const lines: string[] = [];
  const broken: HookCallback = async () => {
    throw new Error('boom in the parser');
  };
  const run = (hook: HookCallback, mode?: 'warn' | 'on') =>
    failClosed('command', hook, mode, (l) => lines.push(l))({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hunter2' } } as never, 'id', { signal: new AbortController().signal });
  const out = (await run(broken)) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /boom in the parser.*guardErrors.*docs\/worker-fence\.md/s);
  assert.deepEqual(await run(broken, 'warn'), {}, 'the recovery switch');
  assert.equal(lines.length, 2);
  assert.ok(!lines.join().includes('hunter2') && !lines.join().includes('boom'));
  const deny = { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: 'no' } };
  assert.equal(await run(async () => deny, 'warn'), deny, 'a refusal stays one under warn');
  assert.deepEqual(await run(async () => ({})), {});
});
