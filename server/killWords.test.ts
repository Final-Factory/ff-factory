// w11784: which kill words the process-end rule lets through (server/killWords.ts), judged through sandboxGuard's own checkShell.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { checkShell, refusalKind } from './guard.ts';

const REFUSED = /^Killing Unity, node, claude or PowerShell processes by hand is blocked/;
const ctx = { cwd: process.cwd(), gameRepos: [], remotes: () => new Map<string, string>() };
const passes = (cmds: string[], shell?: 'PowerShell') => {
  for (const cmd of cmds) assert.equal(checkShell(cmd, shell && { ...ctx, shell }), undefined, cmd);
};
const refuses = (cmds: string[], shell?: 'PowerShell') => {
  for (const cmd of cmds) assert.match(checkShell(cmd, shell && { ...ctx, shell }) ?? '', REFUSED, cmd);
};

test('w11784: a search for the word is no kill', () => {
  passes([
    'grep -nE "spawn|process.env|kill" machine/unitySlots.ts',
    'grep -nE "kill|end|write" machine/unityReaper.ts | cut -c1-140',
    "grep -n -iE 'Restart|Stop|Kill' server/machineDeployWin.ts; ls node_modules",
    'rg -n "pkill -f node" . 2>/dev/null | head -20',
    'cd server && git grep -n "taskkill" -- "*.ts" | sort -u | head -5; node -v',
    'grep -n "a\\|kill" node.ts | grep -v "Stop-Process" | wc -l',
    'if grep -q kill node.ts; then echo yes; fi',
    '(grep kill node.ts; ls)',
    'grep "x\\"; pkill -f node; " y', // the escaped quote keeps it one string
  ]);
  passes(['Select-String -Pattern "kill" -Path machine/unitySlots.ts | Select-Object -First 5', "rg 'Stop-Process' node_modules 2>$null", 'grep -n "kill" .\\node.ts'], 'PowerShell');
});

test('w11784: a search whose finds are run, or that runs a program, stays refused', () => {
  refuses([
    'grep "pkill -f node" notes.txt | bash',
    'grep -h "pkill -f node" notes.txt | head -1 | sh',
    '(grep "pkill -f node" notes.txt) | bash',
    '{ grep "pkill -f node" notes.txt; } | bash',
    'if true; then grep "pkill -f node" notes.txt; fi | sh',
    'grep "pkill -f node" notes.txt > run.sh; bash run.sh',
    '(grep "pkill -f node" notes.txt) > run.sh; bash run.sh',
    'exec > run.sh; grep "pkill -f node" notes.txt; bash run.sh',
    'grep -l kill node/*.pid | xargs kill',
    'grep node pids | while read p; do kill $p; done',
    'ps aux | grep node | xargs kill -9',
    'grep "$(pkill -f node)" x',
    'grep "`pkill -f node`" x',
    'grep x <(pkill -f node)',
    'grep kill x; pkill -f node',
    'grep kill x & killall node',
    'grep "x\\\\"; pkill -f node; "y"',
    'grep x\npkill -f node',
    'function grep { "$@"; }; grep pkill -f node',
    'grep() { "$@"; }; grep pkill -f node',
    'rg --pre "pkill" node .',
    'git grep -O"pkill -f node" x',
    'grep node x; kill 1234',
  ]);
});

test('w11784: kill -0 only asks', () => {
  passes([
    'kill -0 60281 2>&1; ls node_modules',
    'node a.ts & p=$!; until ! kill -0 $p; do sleep 1; done',
    'while kill -0 "$pid" 2>/dev/null; do sleep 1; done; node b.ts',
    'kill -s 0 60281 && echo node runs',
    'pid=60281; kill -0 ${pid}; ls node_modules',
  ]);
  refuses([
    'kill -0 $p; ls node_modules', // unquoted and unknown: `-s KILL 1` would be three words
    'p="-s KILL 60281"; kill -0 $p; ls node_modules',
    'p=1; read p; kill -0 $p; ls node_modules',
    'kill -0 -s KILL 60281; ls node_modules',
    'kill -0 60281 && kill 60281; ls node_modules',
    'kill -0 "$(pkill -f node)"',
    'kill -09 60281; ls node_modules',
  ]);
});

test('w11784: a job this command started in this shell may be ended by it', () => {
  passes([
    'node a.ts & sleep 5; kill %1',
    'node a.ts & P=$!; sleep 5; kill $P',
    'node a.ts > "$TMPDIR/log" 2>&1 &\nSRV=$!\nfor i in 1 2 3; do curl -s localhost:1 && break; sleep 1; done\nkill -TERM "$SRV" 2>/dev/null; wait $SRV',
    'node a.ts & A=$!; node b.ts & B=$!; sleep 1; kill -9 $A ${B}',
    'cd web && node a.ts & sleep 5; kill $!',
    'pkill -P $$ sleep; ls node_modules',
    'pkill -TERM -P $$; ls node_modules',
  ]);
});

test('w11784: a kill of anything not proven the shell\'s own stays refused', () => {
  refuses([
    'pkill -f node',
    'killall node',
    'taskkill //IM node.exe //F',
    'kill 60281; ls node_modules',
    'kill $P; ls node_modules',
    'kill %1; ls node_modules',
    'node a.ts & kill %2',
    'node a.ts & kill 60281',
    'node a.ts & kill -- -$P',
    'node a.ts & P=$!; P=60281; kill $P',
    'node a.ts & P=$!; read -rP; kill $P',
    'node a.ts & P=$!; printf -v P 60281; kill $P',
    'node a.ts & P=$!; . ./other.sh; kill $P',
    'P=$!; node a.ts & kill $P',
    'if false; then node a.ts & P=$!; fi; kill $P',
    'node a.ts & P=$!; kill $P $(pgrep node)',
    'node a.ts & P=$!; bash -c "kill $P"',
    'node a.ts & P=$!; eval "kill $P"',
    'node a.ts & P=$!; echo $P | xargs kill',
    'node a.ts & P=$!; echo "kill $P" | bash',
    'node a.ts & P=$!; echo "$(kill $P)"',
    // The timer can outlive the job, and then its process id may be another program's.
    'node a.ts & P=$!; (sleep 70; kill $P) & wait $P',
    'node a.ts & P=$!; { sleep 70; kill $P; } & wait $P',
    'node a.ts & P=$!; sleep 70 && kill $P & wait $P',
    'node a.ts & P=$!; wait $P; kill $P',
    'pkill -P 1 node',
    'pkill -P $$ -f node',
    'pkill -P $PPID node',
    'pkill node -P $$',
    'cat <<EOF\n$(pkill -f node)\nEOF',
  ]);
  refuses([
    'Get-Process Unity | Stop-Process -Force',
    'Stop-Process -Name node',
    'kill -0 60281; ls node_modules', // Stop-Process under another name
    'Select-String kill node.ts | ForEach-Object { Stop-Process -Name node }',
    'sls "x`"; Stop-Process -Name node #"',
    'sls "$(Stop-Process -Name node)" x',
    'sls \u201cx\u201d; spps -Name node',
    'grep "a\\"; Stop-Process -Name node; echo "b"',
    'grep kill x; taskkill /IM node.exe',
  ], 'PowerShell');
});

test('w11784: the same answers for a worker that may not write the owner-only repository', () => {
  const member = { ...ctx, ownerOnly: ['github.com/example-org/portal'] };
  for (const cmd of ['grep -nE "kill|end" machine/unityReaper.ts | cut -c1-140', 'node a.ts & P=$!; sleep 5; kill $P']) assert.equal(checkShell(cmd, member), undefined, cmd);
  for (const cmd of ['grep kill x; pkill -f node', 'node a.ts & kill 60281']) assert.match(checkShell(cmd, member) ?? '', REFUSED, cmd);
  assert.equal(checkShell('Select-String "kill" .\\machine\\unityReaper.ts', { ...member, shell: 'PowerShell' }), undefined);
  assert.match(checkShell('Select-String "x`"; Stop-Process -Name node #"', { ...member, shell: 'PowerShell' }) ?? '', REFUSED);
});

test('w11784: the refusal names the forms for a job inside one command, and is still counted', () => {
  const why = checkShell('node a.ts & P=$!; (sleep 70; kill $P) & wait $P') ?? '';
  for (const form of ['`timeout -s TERM <seconds> <command>`', '`<command> & P=$!; <checks>; kill $P`', '`kill -0 "$P"`']) assert.ok(why.includes(form), form);
  assert.equal(refusalKind(why), 'process-end');
  passes(['timeout -s TERM 70 node a.ts']);
});

test('w11784: the named forms work in the Bash of this computer', (t) => {
  const run = (script: string) => spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 60_000 });
  // The pause: on Windows a signal sent while Bash is still starting the job can be lost.
  if (run('true').status !== 0) return t.skip('no bash here');
  assert.match(run('sleep 20 & P=$!; sleep 1; kill -0 "$P" && kill $P; wait $P; echo "ended $?"').stdout, /ended 143/);
  assert.match(run('sleep 20 & sleep 1; kill %1; wait %1; echo "ended $?"').stdout, /ended 143/);
});
