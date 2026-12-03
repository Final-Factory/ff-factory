import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxGuard, withoutTextArgs } from './guard.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import {
  bashPath,
  checkWorkerSsh,
  ensureSshRefuse,
  sshRefuseDir,
  sshRefuseEnvScript,
  sshRefuseFiles,
  sshRefusePathEnv,
  GITHUB_SSH_PREFIXES,
  REFUSING_SSH_COMMAND,
  WORKER_SSH_VAR,
  workerSshGitEnv,
  workerSshLine,
  workerSshMode,
  workerSshSpecEnv,
} from './workerSsh.ts';

const refused = (cmd: string) => checkWorkerSsh(withoutTextArgs(cmd));

test('ssh, scp and sftp to another machine are refused in Linux, macOS and Windows spellings, naming the route', () => {
  for (const cmd of [
    'ssh biscuit',
    'ssh -p 2222 lothsahn@biscuit.local uptime',
    'ssh -i ~/.ssh/id_ed25519 m5 "ls ~/ffw"',
    '/usr/bin/ssh m5',
    'scp build.zip m5:/Users/lothsahn/ffw/',
    'sftp biscuit',
    'ssh.exe beast',
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe beast',
    '"C:/Program Files/Git/usr/bin/ssh.exe" beast',
    'cd /tmp && ssh m5 ls',
    'echo hi; scp a biscuit:/tmp/a',
    'plink -batch beast dir',
    'sshpass -p x ssh m5',
    'ssh-add -l',
    'ssh-copy-id m5',
    'tailscale ssh biscuit',
    'rsync -av -e ssh out/ biscuit:/home/lothsahn/ffw/out/',
    'rsync -av out/ m5:ffw/out/',
  ])
    assert.match(refused(cmd) ?? '', /^Refused \(w7344, only the ops worker uses ssh\):.*hand it up to your orchestrator.*https/, cmd);
});

test('PowerShell remoting over ssh and shell payloads are refused', () => {
  for (const cmd of [
    'Enter-PSSession -HostName biscuit',
    'Invoke-Command -HostName m5 -ScriptBlock { ls }',
    'bash -c "ssh m5 uptime"',
    "sh -c 'scp a m5:/tmp'",
    'powershell -Command "ssh beast"',
    'pwsh -NoProfile -Command "& ssh.exe beast"',
    'cmd /c ssh beast',
  ])
    assert.ok(refused(cmd), cmd);
});

test('git, git-lfs and gh over ssh are refused; over https they are not', () => {
  for (const cmd of [
    'git clone git@github.com:Final-Factory/ff-factory.git',
    'git remote add up git@github.com:Final-Factory/ffu.git',
    'git remote set-url origin ssh://git@github.com/Final-Factory/ff-factory.git',
    'git push git+ssh://git@github.com/Final-Factory/ff-factory.git HEAD',
    'git fetch lothsahn@biscuit:/home/lothsahn/ffw/repo',
    'git -c core.sshCommand="ssh -i k" fetch',
    'git config core.sshCommand "ssh -i k"',
    'git config --global url.git@github.com:.insteadOf https://github.com/',
    'gh config set git_protocol ssh',
    'gh auth login --git-protocol ssh',
    'gh ssh-key list',
    'npm install git+ssh://git@github.com/x/y.git',
    'cargo install --git ssh://git@github.com/x/y.git',
  ])
    assert.ok(refused(cmd), cmd);
  for (const cmd of [
    'git clone https://github.com/Final-Factory/ff-factory.git',
    'git remote set-url origin https://github.com/Final-Factory/ff-factory.git',
    'git push -u origin w7344-worker-ssh',
    'git fetch origin main && git merge origin/main',
    'git log --author=noreply@users.noreply.github.com',
    'gh pr create --title "x" --body "uses ssh"',
    'gh config set git_protocol https',
    'gh pr view 12 --json url',
    'git lfs pull',
    'ffu-slot take --branch main',
    'cargo build --release',
  ])
    assert.equal(refused(cmd), undefined, cmd);
});

test('text, searches and version checks that only mention ssh are allowed', () => {
  for (const cmd of [
    'ssh -V',
    'grep -rn "ssh " docs/',
    'rg ssh server/',
    'git commit -m "workers no longer ssh to m5; scp too"',
    'echo "do not ssh"',
    'cat ~/.ssh_notes.md',
    'ls server/workerSsh.ts',
    'node --test server/workerSsh.test.ts',
    'Get-Content docs/worker-fence.md | Select-String ssh',
    'rsync -av out/ C:/ffw/out/',
    'rsync -av out/ /v/ffw/tmp/out/',
    'echo $GIT_SSH_COMMAND',
  ])
    assert.equal(refused(cmd), undefined, cmd);
});

test("setting or clearing git's ssh program or the agent socket is refused in every shell", () => {
  for (const cmd of [
    'export GIT_SSH_COMMAND="ssh -i k"',
    'GIT_SSH_COMMAND=ssh git fetch',
    'unset GIT_SSH_COMMAND',
    'env -u GIT_SSH_COMMAND git fetch',
    '$env:GIT_SSH_COMMAND = "ssh"',
    'Remove-Item env:GIT_SSH_COMMAND',
    'set GIT_SSH=C:\\plink.exe',
    'setx GIT_SSH_COMMAND ssh',
    "[Environment]::SetEnvironmentVariable('GIT_SSH_COMMAND', 'ssh')",
    'export SSH_AUTH_SOCK=/tmp/agent.sock',
    '$env:SSH_AUTH_SOCK = "\\\\.\\pipe\\openssh-ssh-agent"',
  ])
    assert.ok(refused(cmd), cmd);
});

test('review of w7363: ssh in a pipeline, loop, subshell, group, function, substitution, eval, wsl or encoded PowerShell is refused', () => {
  const enc = Buffer.from('ssh m5 hostname', 'utf16le').toString('base64');
  for (const cmd of [
    'for m in m3 m5; do ssh $m hostname; done',
    'h=$(ssh m5 hostname)',
    'echo `ssh m5 hostname`',
    'echo "$(ssh m5 hostname)"',
    'cat k | ssh m5 "cat > k"',
    'echo hi | ssh m5',
    'if true; then ssh m5; fi',
    'if ssh m5 true; then echo up; fi',
    'while true; do scp a m5:/tmp; done',
    '(ssh m5)',
    '{ ssh m5; }',
    '! ssh m5',
    'diff <(ssh m5 cat a) b',
    'f(){ ssh m5; }; f',
    'function f { ssh m5; }',
    'echo m5 | xargs -I{} ssh {}',
    'echo m5 | xargs -I {} ssh {}',
    'parallel ssh {} uptime ::: m3 m5',
    'watch -n 5 ssh m5 uptime',
    'find . -name x -exec scp {} m5:/tmp \;',
    'Start-Process -FilePath ssh -ArgumentList m5',
    'eval "ssh m5"',
    'eval ssh m5',
    'iex "ssh m5"',
    'Invoke-Expression "ssh m5"',
    '& { ssh m5 }',
    'wsl ssh m5',
    'wsl -d Ubuntu -- ssh m5',
    `pwsh -EncodedCommand ${enc}`,
    `powershell -enc ${enc}`,
    'python -c "import subprocess; subprocess.run([\'ssh\', \'m5\'])"',
    'node -e "require(\'child_process\').execSync(\'ssh m5 ls\')"',
    'ssh-keygen -y -f ~/.ssh/id_ed25519',
    'curl sftp://m5/home/x',
    'curl -O scp://m5/x',
  ])
    assert.match(refused(cmd) ?? '', /^Refused \(w7344/, cmd);
});

test('review of w7363: emptying the environment or un-exporting git\'s ssh program is refused', () => {
  for (const cmd of ['env -i git fetch', 'env -i PATH=$PATH git fetch', 'env - git fetch', 'env --ignore-environment git fetch', 'env --unset=GIT_SSH_COMMAND git fetch', 'export -n GIT_SSH_COMMAND', 'declare +x GIT_SSH_COMMAND'])
    assert.ok(refused(cmd), cmd);
  for (const cmd of ['env FOO=1 grep -i x file', 'env | grep GIT', 'printenv GIT_SSH_COMMAND'])
    assert.equal(refused(cmd), undefined, cmd);
});

test('review of w7363: searching for or printing ssh URLs is allowed; git config insteadOf is judged by where it sends git', () => {
  for (const cmd of [
    'grep -rn "ssh://" docs',
    "rg 'git+ssh://' server",
    'Select-String -Pattern "ssh://" -Path x',
    'echo "clone ssh://git@github.com/a/b"',
    'git log --grep "ssh://x"',
    'git log -S "git@github.com:" --oneline',
    'git config --global url.https://github.com/.insteadOf git@github.com:',
    'xargs grep ssh < files.txt',
    'find . -name ssh',
    'git show HEAD:docs/worker-fence.md | grep ssh',
  ])
    assert.equal(refused(cmd), undefined, cmd);
  for (const cmd of ['git config --global url.ssh://git@github.com/.insteadOf https://github.com/', 'git config remote.origin.url git@github.com:a/b.git', 'git submodule add git@github.com:a/b.git'])
    assert.ok(refused(cmd), cmd);
});

const decide = async (g: ReturnType<typeof sandboxGuard>, tool_name: string, command: string) => {
  const input = { hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, tool_use_id: 'x', session_id: 's', transcript_path: '', cwd: '' };
  const r = (await g(input as never, 'x', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  return { decision: r.hookSpecificOutput?.permissionDecision ?? 'allow', reason: r.hookSpecificOutput?.permissionDecisionReason ?? '' };
};

test('sandboxGuard refuses ssh only when the daemon turned workerSsh on', async () => {
  const base = { sandboxId: 'sb1', sandboxPath: 'C:/ffsb/sb1', protectedPaths: [], prBase: () => undefined, evidence: () => undefined };
  const on = sandboxGuard({ ...base, workerSsh: true });
  const off = sandboxGuard(base);
  for (const [tool, cmd] of [['Bash', 'ssh m5 uptime'], ['PowerShell', 'ssh.exe beast'], ['Bash', 'git clone git@github.com:Final-Factory/ffu.git']] as const) {
    const r = await decide(on, tool, cmd);
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /w7344/, cmd);
    assert.equal((await decide(off, tool, cmd)).decision, 'allow', cmd);
  }
  assert.equal((await decide(on, 'Monitor', 'for m in m3 m5; do ssh $m uptime; done')).decision, 'deny', 'the Monitor tool runs a shell too');
  assert.equal((await decide(off, 'Monitor', 'ssh m5 uptime')).decision, 'allow');
  assert.equal((await decide(on, 'Bash', 'git push -u origin sandbox/sb1')).decision, 'allow');
  assert.equal((await decide(on, 'Bash', 'git clone https://github.com/Final-Factory/ffu.git')).decision, 'allow');
});

test('review of w7365: ssh anywhere in a command, outside a read or print verb, is refused through sandboxGuard', async () => {
  const base = { sandboxId: 'sb1', sandboxPath: 'C:/ffsb/sb1', protectedPaths: [], prBase: () => undefined, evidence: () => undefined };
  const on = sandboxGuard({ ...base, workerSsh: true });
  const off = sandboxGuard(base);
  const denied = [
    // 1: PowerShell assignment, parenthesised argument and scriptblocks
    ['PowerShell', '$r = ssh m5 hostname'],
    ['PowerShell', 'Write-Output (ssh m5 hostname)'],
    ['PowerShell', '@(ssh m5 hostname)'],
    ['PowerShell', "'m5','m3' | ForEach-Object { ssh $_ uptime }"],
    ['PowerShell', "'m5' | % { ssh $_ uptime }"],
    ['PowerShell', 'foreach ($h in @("m5")) { ssh $h uptime }'],
    ['PowerShell', 'if ($true) { ssh m5 uptime }'],
    ['PowerShell', 'Invoke-Command -ScriptBlock { ssh m5 uptime }'],
    ['PowerShell', 'Start-Job { ssh m5 uptime }'],
    // 2: wrappers with a flag value, and a wrapper in front of a shell's -c
    ['Bash', 'timeout -s TERM 30 ssh m5 uptime'],
    ['Bash', 'timeout 30 bash -c "ssh m5 uptime"'],
    ['Bash', 'nohup bash -c "ssh m5 uptime" &'],
    ['Monitor', 'timeout 600 bash -c "ssh m5 tail -f log"'],
    ['Bash', 'sudo -u ben ssh m5'],
    ['Bash', 'nice -n 10 ssh m5'],
    ['Bash', 'exec -a x ssh m5'],
    ['Bash', 'env -C /tmp ssh m5'],
    ['Bash', 'echo m5 | xargs -I{} sh -c "ssh {} uptime"'],
    ['Bash', 'find . -exec sh -c "ssh m5" \\;'],
    // 3: a substitution after a ' inside double quotes
    ['Bash', 'echo "it\'s $(ssh m5 hostname)"'],
    ['Bash', 'echo "\'" $(ssh m5 hostname)'],
    // 4: a runner given one quoted command, or a flag value it does not know
    ['Bash', 'watch "ssh m5 uptime"'],
    ['Bash', 'parallel "ssh {} uptime" ::: m5 m3'],
    ['Bash', 'script -c "ssh m5" /dev/null'],
    ['Bash', 'flock /tmp/l ssh m5'],
    ['Bash', 'taskset 0x1 ssh m5'],
    // 5: text fed to a shell's stdin
    ['Bash', 'echo "ssh m5 uptime" | bash'],
    ['Bash', "cat <<'EOF' | sh\nssh m5 uptime\nEOF"],
    ['Bash', "bash <<'EOF'\nssh m5 uptime\nEOF"],
    ['PowerShell', '"ssh m5 uptime" | iex'],
    // P3
    ['Bash', 'sshfs m5:/ /mnt'],
    ['Bash', 'docker -H ssh://m5 ps'],
    ['Bash', 'DOCKER_HOST=ssh://m5 docker ps'],
    ['PowerShell', 'Remove-Item Env:GIT_*'],
    ['Bash', 'git -c url.git@github.com:.insteadOf=https://github.com/ fetch'],
  ] as const;
  for (const [tool, cmd] of denied) {
    const r = await decide(on, tool, cmd);
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /w7344/, cmd);
  }
  // The ordinary commands that name ssh as data stay as the guard without the switch decides them.
  for (const [tool, cmd] of [
    ['Bash', 'command -v ssh'],
    ['Bash', 'which ssh'],
    ['PowerShell', 'Get-Command ssh'],
    ['PowerShell', 'Get-Process ssh -ErrorAction SilentlyContinue'],
    ['Bash', 'pgrep -l ssh'],
    ['Bash', 'ls /etc/ssh'],
    ['Bash', 'grep -n "ssh m5" docs/worker-fence.md'],
    ['Bash', "sed -n '/ssh m5/p' docs/worker-fence.md"],
    ['Bash', 'echo "do not ssh to m5"'],
    ['PowerShell', 'Write-Output "ssh is refused"'],
    ['Bash', 'ff-pr push --title "w7344: workers\' ssh is refused" --body-file x.md'],
    ['Bash', 'node --test server/workerSsh.test.ts'],
    ['Bash', 'git log --oneline --grep ssh'],
    ['Bash', 'gh pr list --search "ssh"'],
    ['Bash', 'cat script.sh | bash'],
    ['Bash', 'git clone https://github.com/Final-Factory/ffu.git'],
    ['Bash', 'git config --global url.https://github.com/.insteadOf git@github.com:'],
    ['Bash', 'timeout -s TERM 600 ./FinalFactory -ffSoloQuitAfterSeconds 500'],
  ] as const)
    assert.equal((await decide(on, tool, cmd)).decision, (await decide(off, tool, cmd)).decision, cmd);
});

test('the switch: only "refuse" is on, the spec env carries it, and the start-up line says which', () => {
  assert.equal(workerSshMode('refuse'), 'refuse');
  for (const v of [undefined, 'off', 'on', true, 'REFUSE']) assert.equal(workerSshMode(v), 'off');
  assert.deepEqual(workerSshSpecEnv('refuse'), { [WORKER_SSH_VAR]: 'refuse' });
  assert.deepEqual(workerSshSpecEnv('off'), {});
  assert.deepEqual(workerSshSpecEnv(undefined), {});
  assert.match(workerSshLine('refuse'), /^worker ssh: refuse/);
  assert.match(workerSshLine(undefined), /^worker ssh: off/);
  assert.match(workerSshLine('yes'), /neither "off" nor "refuse"/);
});

test('a worker git env appends https insteadOf after earlier entries and sets the refusing ssh program', () => {
  const prior = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '!gh auth git-credential' };
  const env = workerSshGitEnv(prior);
  assert.equal(env.GIT_CONFIG_COUNT, String(2 + GITHUB_SSH_PREFIXES.length));
  assert.equal(env.GIT_CONFIG_KEY_0, undefined, 'earlier entries are kept, not overwritten');
  GITHUB_SSH_PREFIXES.forEach((p, i) => {
    assert.equal(env[`GIT_CONFIG_KEY_${2 + i}`], 'url.https://github.com/.insteadOf');
    assert.equal(env[`GIT_CONFIG_VALUE_${2 + i}`], p);
  });
  assert.equal(env.GIT_SSH_COMMAND, REFUSING_SSH_COMMAND);
  assert.equal(workerSshGitEnv({}).GIT_CONFIG_COUNT, String(GITHUB_SSH_PREFIXES.length));
});

const spec = (env: Record<string, string>): LaunchSpec => ({ cwd: os.tmpdir(), settingSources: [], append: '', strictMcp: true, env, guard: { id: 'x', ownPath: os.tmpdir(), protectedPaths: [], gameRepos: [] } });

test('buildOptions: under refuse the worker env has the refusing ssh program and no GIT_SSH or agent socket; off leaves it alone', () => {
  const daemonEnv = { PATH: process.env.PATH, GIT_SSH: 'C:/plink.exe', SSH_AUTH_SOCK: '/tmp/agent.sock' } as NodeJS.ProcessEnv;
  const on = buildOptions(spec({ [WORKER_SSH_VAR]: 'refuse' }), {}, daemonEnv).env ?? {};
  assert.equal(on.GIT_SSH_COMMAND, REFUSING_SSH_COMMAND);
  assert.equal(on.GIT_SSH, undefined);
  assert.equal(on.SSH_AUTH_SOCK, undefined);
  assert.ok(Object.keys(on).some((k) => k.startsWith('GIT_CONFIG_VALUE_') && on[k] === 'git@github.com:'));
  const off = buildOptions(spec({}), {}, daemonEnv).env ?? {};
  assert.equal(off.GIT_SSH_COMMAND, undefined);
  assert.ok(!Object.values(off).includes('git@github.com:'));
});

test('real git: a GitHub ssh URL is rewritten to https, and any other ssh remote fails with the route before ssh runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7344-'));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, ...workerSshGitEnv({}), GIT_TERMINAL_PROMPT: '0' };
    for (const k of Object.keys(env)) if (k === 'GIT_DIR' || k === 'GIT_WORK_TREE') delete env[k];
    const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(git('init', '-q').status, 0);
    assert.equal(git('remote', 'add', 'origin', 'git@github.com:Final-Factory/ff-factory.git').status, 0);
    assert.equal(git('ls-remote', '--get-url', 'origin').stdout.trim(), 'https://github.com/Final-Factory/ff-factory.git');
    assert.equal(git('remote', 'add', 'other', 'nobody@w7344-no-such-host.invalid:repo.git').status, 0);
    const r = git('fetch', 'other');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /FF Factory \(w7344\): this worker's git does not use ssh/);
    const port = git('ls-remote', 'ssh://nobody@w7344-no-such-host.invalid:2222/repo.git');
    assert.notEqual(port.status, 0);
    assert.match(port.stderr, /FF Factory \(w7344\)/, 'a URL with a port gets the route too');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the PATH barrier: shims per OS, Git Bash paths, PATH first once in every spelling, and the env script', () => {
  assert.equal(bashPath(String.raw`V:\ffw\tools-medium\ssh-refuse`, 'win32'), '/v/ffw/tools-medium/ssh-refuse');
  assert.equal(bashPath('/home/x/ffw/tools-medium/ssh-refuse', 'linux'), '/home/x/ffw/tools-medium/ssh-refuse');
  assert.equal(sshRefuseDir(String.raw`V:\ffw`, 'win32'), String.raw`V:\ffw\tools-medium\ssh-refuse`);
  assert.equal(sshRefuseDir('/Users/x/ffw', 'darwin'), '/Users/x/ffw/tools-medium/ssh-refuse');
  assert.deepEqual(Object.keys(sshRefuseFiles('linux')).sort(), ['scp', 'sftp', 'ssh']);
  assert.deepEqual(Object.keys(sshRefuseFiles('win32')).sort(), ['scp', 'scp.cmd', 'sftp', 'sftp.cmd', 'ssh', 'ssh.cmd']);
  for (const text of Object.values(sshRefuseFiles('win32'))) assert.match(text, /exit (\/b )?255/);
  const win = sshRefusePathEnv({ Path: String.raw`C:\a;D:\shim`, PATH: String.raw`C:\b` }, String.raw`D:\shim`, String.raw`D:\shim\env.sh`, 'win32');
  assert.deepEqual(win, { CLAUDE_ENV_FILE: String.raw`D:\shim\env.sh`, Path: String.raw`D:\shim;C:\a`, PATH: String.raw`D:\shim;C:\b` });
  assert.deepEqual(sshRefusePathEnv({}, '/r/s', '/r/s/env.sh', 'linux'), { CLAUDE_ENV_FILE: '/r/s/env.sh', PATH: '/r/s' });
  const script = sshRefuseEnvScript(String.raw`V:\ffw\tools-medium\ssh-refuse`, 'win32', String.raw`V:\x\prior.sh`);
  assert.match(script, /\. '\/v\/x\/prior\.sh'/);
  assert.match(script, /export PATH='\/v\/ffw\/tools-medium\/ssh-refuse':"\$PATH"$/m);
});

test('the PATH barrier on this OS: ssh, scp and sftp by name run the refusal in a shell, after a login profile, and through git', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w7344-barrier-'));
  try {
    const { dir, envFile } = ensureSshRefuse(root);
    assert.equal(dir, sshRefuseDir(root));
    // a second launch keeps the same files; a link planted in place of a shim is replaced
    fs.rmSync(path.join(dir, 'scp'));
    let linked = true;
    try {
      fs.symlinkSync(envFile, path.join(dir, 'scp'));
    } catch {
      linked = false; // Windows without the symlink privilege: the file is just made again
    }
    ensureSshRefuse(root);
    assert.ok(!fs.lstatSync(path.join(dir, 'scp')).isSymbolicLink(), `linked ${linked}`);
    const env = { ...process.env, ...sshRefusePathEnv(process.env, dir, envFile) } as NodeJS.ProcessEnv;
    // a login profile that puts the system's folders first, as Git Bash's /etc/profile and macOS path_helper do; the env
    // script (run before each Bash command, after the snapshot) puts the barrier back in front
    const sysFirst = `PATH="/usr/bin:/bin:$PATH"; . '${bashPath(envFile).replace(/'/g, `'\''`)}'`;
    for (const prog of ['ssh m5 uptime', 'scp a m5:b', 'sftp m5', 'bash -xc "ssh m5 uptime"']) {
      const r = spawnSync('bash', ['-c', `${sysFirst}; ${prog}`], { env, encoding: 'utf8' });
      assert.equal(r.status, 255, `${prog}: ${r.stderr}`);
      assert.match(r.stderr, /only the ops worker uses ssh/);
    }
    // git started from the shell with no GIT_SSH_COMMAND still finds the refusing ssh first
    const g = spawnSync('bash', ['-c', `${sysFirst}; unset GIT_SSH_COMMAND GIT_SSH; git ls-remote ssh://git@example.invalid/x`], { env, encoding: 'utf8' });
    assert.notEqual(g.status, 0);
    assert.match(g.stderr, /only the ops worker uses ssh/);
    if (process.platform === 'win32') {
      // PowerShell, cmd and node find ssh.cmd ahead of System32\OpenSSH\ssh.exe
      const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'ssh m5 hostname; exit $LASTEXITCODE'], { env, encoding: 'utf8' });
      assert.equal(ps.status, 255, ps.stderr);
      assert.match(ps.stderr, /only the ops worker uses ssh/);
      const cmd = spawnSync('cmd.exe', ['/d', '/c', 'ssh m5 hostname'], { env, encoding: 'utf8' });
      assert.equal(cmd.status, 255, cmd.stderr);
      // w7375's review: CreateProcess (node's spawn without a shell, python's subprocess, .NET Process.Start, `ssh.exe` by
      // name) searches PATH for ssh.exe only: the refusing ssh.exe, scp.exe and sftp.exe win there
      for (const prog of ['ssh', 'scp', 'sftp', 'ssh.exe']) {
        const r = spawnSync(prog, ['-V'], { env, encoding: 'utf8' });
        assert.equal(r.status, 255, `${prog}: ${r.stderr} ${String(r.error ?? '')}`);
        assert.match(r.stderr, /only the ops worker uses ssh/);
      }
      const net = spawnSync('powershell.exe', ['-NoProfile', '-Command', "$p = [Diagnostics.Process]::Start((New-Object Diagnostics.ProcessStartInfo -Property @{ FileName = 'ssh'; Arguments = '-V'; UseShellExecute = $false })); $p.WaitForExit(); exit $p.ExitCode"], { env, encoding: 'utf8' });
      assert.equal(net.status, 255, net.stderr);
      const exeByName = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'ssh.exe -V; exit $LASTEXITCODE'], { env, encoding: 'utf8' });
      assert.equal(exeByName.status, 255, exeByName.stderr);
      // built once: a second launch keeps the programs (no rebuild while one may be running)
      const before = fs.statSync(path.join(dir, 'ssh.exe')).mtimeMs;
      ensureSshRefuse(root);
      assert.equal(fs.statSync(path.join(dir, 'ssh.exe')).mtimeMs, before);
    } else {
      // w7375's review: a fenced worker can chmod what it cannot write; the next launch mends the modes
      fs.chmodSync(path.join(dir, 'ssh'), 0o644);
      fs.chmodSync(dir, 0o000);
      ensureSshRefuse(root);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
      assert.equal(fs.statSync(path.join(dir, 'ssh')).mode & 0o777, 0o755);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildOptions: under refuse a worker gets the barrier first on PATH and CLAUDE_ENV_FILE; off and no worker root leave them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w7344-launch-'));
  try {
    const withRoot = (env: Record<string, string>): LaunchSpec => ({ ...spec(env), guard: { ...spec(env).guard, workerRoot: root } });
    // A daemon's PATH never holds the barrier; this test's may, run by a worker under refuse (w5616: it failed there, on biscuit).
    const daemonPath = (process.env.PATH ?? '').split(path.delimiter).filter((p) => !p.includes('ssh-refuse')).join(path.delimiter);
    const daemonEnv = { PATH: daemonPath } as NodeJS.ProcessEnv;
    const on = buildOptions(withRoot({ [WORKER_SSH_VAR]: 'refuse' }), {}, daemonEnv).env ?? {};
    const pathKey = Object.keys(on).find((k) => k.toUpperCase() === 'PATH')!;
    assert.equal(on[pathKey]!.split(path.delimiter)[0], sshRefuseDir(root));
    assert.equal(path.dirname(on.CLAUDE_ENV_FILE!), sshRefuseDir(root));
    assert.ok(fs.existsSync(path.join(sshRefuseDir(root), 'ssh')));
    const off = buildOptions(withRoot({}), {}, daemonEnv).env ?? {};
    assert.equal(off.CLAUDE_ENV_FILE, undefined);
    assert.ok(!Object.values(off).some((v) => String(v).includes('ssh-refuse')));
    // fails closed: a refusing ssh folder that cannot be made starts no worker
    const bad = fs.mkdtempSync(path.join(os.tmpdir(), 'w7344-bad-'));
    try {
      fs.writeFileSync(path.join(bad, 'tools-medium'), 'a file where the folder goes');
      const badSpec: LaunchSpec = { ...spec({ [WORKER_SSH_VAR]: 'refuse' }), guard: { ...spec({}).guard, workerRoot: bad } };
      assert.throws(() => buildOptions(badSpec, {}, daemonEnv), /no worker starts/);
    } finally {
      fs.rmSync(bad, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
