import test from 'node:test';
import assert from 'node:assert/strict';
import { OWN_TEMP_VAR, checkOtherTempWrite, checkSystemTempWrite, closedTempHint, closedTempHook, inOtherTemp, isSystemTemp, otherTempWrites, systemTempWrites, tmpWriteHook, tmpWriteMessage, type TmpWriteContext } from './tmpWriteFence.ts';
import { sandboxGuard } from './guard.ts';

// The three OSes' worker folders, as their daemons set them (FF_WORKER_ROOT, TMPDIR, the sandbox).
const LINUX: TmpWriteContext = {
  root: '/home/biscuit/ffw',
  temp: '/home/biscuit/ffw/tmp/ffa-1',
  sandbox: '/home/biscuit/ffw/sandboxes/slot3',
  cwd: '/home/biscuit/ffw/sandboxes/slot3',
  home: '/home/biscuit',
  env: { TMPDIR: '/home/biscuit/ffw/tmp/ffa-1', HOME: '/home/biscuit' },
};
const MAC: TmpWriteContext = {
  root: '/Users/ben/ffw',
  temp: '/Users/ben/ffw/tmp/ffa-2',
  sandbox: '/Users/ben/ffw/sandboxes/slot1',
  cwd: '/Users/ben/ffw/sandboxes/slot1',
  home: '/Users/ben',
  env: { TMPDIR: '/Users/ben/ffw/tmp/ffa-2', HOME: '/Users/ben' },
};
const WIN: TmpWriteContext = {
  root: 'V:\\ffw',
  temp: 'V:\\ffw\\tmp\\ffa-3',
  sandbox: 'V:\\ffw\\sandboxes\\slot5',
  cwd: 'V:\\ffw\\sandboxes\\slot5',
  home: 'C:\\Users\\loth',
  env: { TMPDIR: 'V:\\ffw\\tmp\\ffa-3', TEMP: 'V:\\ffw\\tmp\\ffa-3', TMP: 'V:\\ffw\\tmp\\ffa-3', USERPROFILE: 'C:\\Users\\loth' },
};
const paths = (cmd: string, ctx: TmpWriteContext) => systemTempWrites(cmd, ctx).map((w) => w.path);
const hows = (cmd: string, ctx: TmpWriteContext) => systemTempWrites(cmd, ctx).map((w) => w.how);

test('w6008: the system temp folders of the three OSes, and nothing else', () => {
  for (const p of ['/tmp', '/tmp/x', '/var/tmp/x', '/private/tmp/x', '/var/folders/zz/abc/t/x', '/private/var/folders/zz/t', 'c:/windows/temp/x', 'c:/users/loth/appdata/local/temp/x'])
    assert.equal(isSystemTemp(p), true, p);
  for (const p of ['/tmpfoo', '/home/biscuit/ffw/tmp/ffa-1/x', '/var/log/x', 'v:/ffw/tmp/ffa-3/x', 'c:/users/loth/appdata/local/templates', 'c:/temp2', '/dev/null'])
    assert.equal(isSystemTemp(p), false, p);
});

test('w6008: the w5973 write that left /tmp/bq_head.ts on biscuit is seen', () => {
  const w = systemTempWrites('git show HEAD:machine/benchQueue.ts > /tmp/bq_head.ts', LINUX);
  assert.deepEqual(w, [{ raw: '/tmp/bq_head.ts', path: '/tmp/bq_head.ts', how: 'redirect' }]);
  assert.match(checkSystemTempWrite('git show HEAD:machine/benchQueue.ts > /tmp/bq_head.ts', LINUX)!, /^Refused: .*\/tmp\/bq_head\.ts \(redirect\).*\/home\/biscuit\/ffw\/tmp\/ffa-1/);
});

test('w6008: redirections in every spelling, on Linux, macOS and Windows', () => {
  for (const [ctx, t] of [[LINUX, '/tmp/a'], [LINUX, '/var/tmp/a'], [MAC, '/private/tmp/a'], [MAC, '/var/folders/zz/x/T/a'], [WIN, '/tmp/a'], [WIN, 'C:\\Users\\loth\\AppData\\Local\\Temp\\a'], [WIN, 'C:/Windows/Temp/a']] as const) {
    for (const cmd of [`echo hi > ${t}`, `echo hi >> ${t}`, `echo hi >${t}`, `echo hi>${t}`, `make 2> ${t}`, `make 2>${t}`, `make &> ${t}`, `make &>${t}`, `Get-Date *> "${t}"`, `cat <<EOF > ${t}\nx\nEOF`])
      assert.equal(paths(cmd, ctx).length, 1, `${cmd}`);
  }
  assert.deepEqual(paths('make > out.log 2>&1', LINUX), []);
  assert.deepEqual(paths('ls 2>/dev/null', LINUX), []);
  assert.deepEqual(paths('echo "a > /tmp/b is text"', LINUX), [], 'a > in quotes');
  assert.deepEqual(paths("grep -E 'x->/tmp' f", LINUX), []);
});

test('w6008: tee, write verbs, copies, moves and deletes into a temp folder', () => {
  assert.deepEqual(hows('ls | tee /tmp/l.txt', LINUX), ['tee']);
  assert.deepEqual(hows('ls | tee -a /var/tmp/l.txt other.txt', LINUX), ['tee']);
  assert.deepEqual(hows('cp machine/x.ts /tmp/', LINUX), ['cp']);
  assert.deepEqual(hows('cp /tmp/x.ts ./here', LINUX), [], 'cp from /tmp only reads it');
  assert.deepEqual(hows('cp -t /private/tmp a b', MAC), ['cp']);
  assert.deepEqual(hows('mv /tmp/a ./b', LINUX), ['mv'], 'a move takes the source away');
  assert.deepEqual(hows('rm -f /tmp/bq_head.ts', LINUX), ['rm'], 'delete nothing in /tmp');
  assert.deepEqual(hows('touch /tmp/probe && mkdir -p /var/tmp/d', LINUX), ['touch', 'mkdir']);
  assert.deepEqual(hows('rsync -a src/ /var/folders/zz/T/dst/', MAC), ['rsync']);
  assert.deepEqual(hows('Copy-Item a.txt -Destination $env:LOCALAPPDATA\\Temp\\a.txt', WIN), ['copy-item']);
  assert.deepEqual(hows('Set-Content -Path C:\\Windows\\Temp\\x.txt -Value hi', WIN), ['set-content']);
  assert.deepEqual(hows('Get-Process | Out-File -FilePath C:\\Users\\loth\\AppData\\Local\\Temp\\p.txt', WIN), ['out-file']);
  assert.deepEqual(hows('"x" | Tee-Object -FilePath /tmp/t.txt', WIN), ['tee-object']);
  assert.deepEqual(hows('New-Item -ItemType Directory -Path C:/Windows/Temp/d', WIN), ['new-item']);
  assert.deepEqual(hows('robocopy src C:\\Windows\\Temp\\dst /E', WIN), ['robocopy']);
  assert.deepEqual(hows('Remove-Item C:\\Users\\loth\\AppData\\Local\\Temp\\old -Recurse', WIN), ['remove-item']);
});

test('w6008: mktemp with a folder or template in a temp folder; bare mktemp uses $TMPDIR and passes', () => {
  assert.deepEqual(hows('f=$(mktemp)', LINUX), []);
  assert.deepEqual(hows('mktemp -d', LINUX), []);
  assert.deepEqual(hows('mktemp --tmpdir x.XXXX', LINUX), [], '--tmpdir alone is $TMPDIR');
  assert.deepEqual(hows('mktemp /tmp/x.XXXXXX', LINUX), ['mktemp']);
  assert.deepEqual(hows('mktemp -p /var/tmp', LINUX), ['mktemp']);
  assert.deepEqual(hows('mktemp --tmpdir=/private/tmp x.XXXX', MAC), ['mktemp']);
  assert.deepEqual(hows('mktemp -d /var/folders/zz/T/run.XXXX', MAC), ['mktemp']);
  assert.deepEqual(hows('mktemp -p /tmp', WIN), ['mktemp'], "Git Bash's /tmp");
});

test("w6008: a tool's output path", () => {
  assert.deepEqual(hows('curl -sL https://x -o /tmp/f.zip', LINUX), ['curl -o']);
  assert.deepEqual(hows('git log --output=/tmp/log.txt', LINUX), ['git --output']);
  assert.deepEqual(hows('Invoke-WebRequest https://x -OutFile C:\\Windows\\Temp\\f.zip', WIN), ['invoke-webrequest -outfile']);
  assert.deepEqual(hows('Unity.exe -batchmode -logFile C:/Users/loth/AppData/Local/Temp/u.log', WIN), ['unity -logfile']);
  assert.deepEqual(hows('dd if=/dev/zero of=/var/tmp/z bs=1M count=1', LINUX), ['dd of=']);
  assert.deepEqual(hows('unzip -q a.zip -d /tmp/a', MAC), ['unzip -d']);
  assert.deepEqual(hows('tar -xzf a.tgz -C /tmp', LINUX), ['tar -C'.toLowerCase()]);
  assert.deepEqual(hows('tar -czf /tmp/a.tgz dir', LINUX), ['tar -f']);
  assert.deepEqual(hows('tar -tzf a.tgz -C /tmp', LINUX), [], 'a listing writes nothing');
  assert.deepEqual(hows('ffmpeg -y -i in.mp4 -t 5 /tmp/out.mp4', MAC), ['ffmpeg']);
  assert.deepEqual(hows('git clone -q https://github.com/x/y.git /tmp/y', LINUX), ['git clone']);
  assert.deepEqual(hows('git worktree add /tmp/wt feature', LINUX), ['git worktree add']);
  assert.deepEqual(hows('sort -o /tmp/s.txt in.txt', LINUX), ['sort -o']);
  assert.deepEqual(hows('grep -o foo /tmp/x', LINUX), [], "grep's -o is a switch, and reading /tmp is not a write");
  assert.deepEqual(hows('git ls-files -o /tmp', LINUX), []);
});

test('w6008: cd into a temp folder makes relative writes count; bash -c and powershell -Command strings are read', () => {
  assert.deepEqual(paths('cd /tmp && echo x > a.txt', LINUX), ['/tmp/a.txt']);
  assert.deepEqual(paths('cd /tmp; cd ~/ffw/tmp/ffa-1; echo x > a.txt', LINUX), [], 'back in ffw');
  assert.deepEqual(paths('Set-Location C:\\Windows\\Temp; "x" | Out-File a.txt', WIN), ['c:/windows/temp/a.txt']);
  assert.deepEqual(paths('bash -c "git show HEAD:x > /tmp/y"', LINUX), ['/tmp/y']);
  assert.deepEqual(paths('powershell -NoProfile -Command "Get-Date | Out-File C:\\Windows\\Temp\\d.txt"', WIN), ['c:/windows/temp/d.txt']);
  assert.deepEqual(paths('timeout -s TERM 60 cp a /tmp/b', LINUX), ['/tmp/b']);
});

test("w6008: the worker's own folders pass, whatever variable spells them", () => {
  for (const cmd of ['git show HEAD:x > "$TMPDIR/bq_head.ts"', 'echo > ${TMPDIR}/a', 'mktemp -p "$TMPDIR"', 'cp a ~/ffw/tmp/ffa-1/b', 'cd "$TMPDIR" && echo > a'])
    assert.deepEqual(paths(cmd, LINUX), [], cmd);
  for (const cmd of ['echo > $TMPDIR/a', 'cp a "$TMPDIR/b"'])
    assert.deepEqual(paths(cmd, MAC), [], cmd);
  // On a Windows worker TEMP and TMP point into ffw, so %TEMP% and $env:TEMP are its own folder.
  for (const cmd of ['echo x > $env:TEMP\\a.txt', 'echo x > %TEMP%\\a.txt', 'Out-File -FilePath "$env:TMP\\a.txt"', 'echo > $TEMP/a', 'cp a /v/ffw/tmp/ffa-3/b', 'echo > V:/ffw/sandboxes/slot5/x'])
    assert.deepEqual(paths(cmd, WIN), [], cmd);
  // ...but a TEMP still on C: (a worker started without the ffw env) is a system temp folder.
  const plain = { ...WIN, env: { ...WIN.env, TEMP: 'C:\\Users\\loth\\AppData\\Local\\Temp' } };
  assert.deepEqual(paths('echo x > $env:TEMP\\a.txt', plain), ['c:/users/loth/appdata/local/temp/a.txt']);
  assert.deepEqual(paths('echo x > /c/Users/loth/AppData/Local/Temp/a.txt', WIN), ['c:/users/loth/appdata/local/temp/a.txt'], 'an MSYS drive path');
  assert.deepEqual(paths('echo > $UNKNOWN/a', LINUX), [], 'an unknown variable is not judged');
  assert.deepEqual(paths('cat /tmp/x | wc -l; ls /var/folders', MAC), [], 'reads');
});

test('w6008: the warn-only hook notes and logs a temp write after it ran, and says nothing otherwise', async () => {
  const lines: string[] = [];
  const h = tmpWriteHook({ root: LINUX.root, temp: LINUX.temp, sandbox: LINUX.sandbox, env: LINUX.env, session: 'ae3c6686', log: (l) => lines.push(l) });
  const call = (tool: string, command: string) =>
    ({ hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { command }, cwd: LINUX.cwd, session_id: 's', transcript_path: '', tool_response: {}, tool_use_id: 'u' }) as never;
  const signal = { signal: new AbortController().signal };
  const note = (out: unknown) => (out as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
  const n = note(await h(call('Bash', 'git show HEAD:machine/benchQueue.ts > /tmp/bq_head.ts'), undefined, signal));
  assert.match(n!, /^w6008: that command wrote into a system temp folder outside ffw: \/tmp\/bq_head\.ts \(redirect\)/);
  assert.match(n!, /\/home\/biscuit\/ffw\/tmp\/ffa-1/);
  assert.match(n!, /Warn-only for now: nothing was refused/);
  assert.match(n!, /Do not delete what you left there/);
  assert.deepEqual(lines, ['tmp write fence (w6008, warn): ae3c6686 Bash: /tmp/bq_head.ts (redirect)']);
  assert.deepEqual(await h(call('Bash', 'git show HEAD:x > "$TMPDIR/x"'), undefined, signal), {});
  assert.deepEqual(await h(call('Read', 'x'), undefined, signal), {});
  assert.deepEqual(lines.length, 1);
  assert.doesNotMatch(tmpWriteMessage([{ raw: '/tmp/a', path: '/tmp/a', how: 'redirect' }], LINUX.temp, 'refuse'), /Warn-only/);
});

test('w6022 review: heredoc text, rsync -t and a tar file named x... are not writes; the misses it found are seen', () => {
  // A heredoc body is the command's input text (here a PR body quoting w5973's command), not a command line.
  assert.deepEqual(paths(`cat > "$TMPDIR/body.md" <<'EOF'\nthe bug: git show HEAD:x > /tmp/bq_head.ts\nEOF\nff-pr push --body-file "$TMPDIR/body.md"`, LINUX), []);
  assert.deepEqual(paths(`git commit -F - <<EOF\ncp a /tmp/b\nEOF`, LINUX), []);
  // ...but the heredoc's own command line is still read, and a body fed to a shell is commands.
  assert.deepEqual(paths(`cat <<'EOF' > /tmp/x\nhi\nEOF`, LINUX), ['/tmp/x']);
  assert.deepEqual(paths(`bash <<'EOF'\necho hi > /tmp/y\nEOF`, LINUX), ['/tmp/y']);
  // rsync's -t keeps times; cp's and mv's -t is the target folder.
  assert.deepEqual(paths('rsync -t /tmp/src/ "$TMPDIR/dst/"', LINUX), []);
  assert.deepEqual(paths('rsync -avt src/ /tmp/dst/', LINUX), ['/tmp/dst']);
  assert.deepEqual(paths('cp -t "/tmp/d" a b', LINUX), ['/tmp/d']);
  assert.deepEqual(paths('mv -t /var/tmp/d a', LINUX), ['/var/tmp/d']);
  // tar's mode is its first word or an option bundle, never a file name that starts with x.
  assert.deepEqual(paths('tar -czf "$TMPDIR/a.tgz" -C /tmp xfile', LINUX), []);
  assert.deepEqual(paths('tar -xzf a.tgz -C /tmp', LINUX), ['/tmp']);
  assert.deepEqual(paths('tar xzf a.tgz -C /tmp', LINUX), ['/tmp']);
  assert.deepEqual(paths('tar --extract -f a.tar -C /tmp', LINUX), ['/tmp']);
  // A redirection glued after a quote, and >| (clobber), are redirections.
  assert.deepEqual(paths("echo 'hi'>/tmp/x", LINUX), ['/tmp/x']);
  assert.deepEqual(paths('echo hi >| /tmp/x', LINUX), ['/tmp/x']);
  assert.deepEqual(paths('echo "a > /tmp/q" > "$TMPDIR/o"', LINUX), []);
  // git clone's flag values do not shift its destination; --separate-git-dir writes too.
  assert.deepEqual(paths('git clone --depth 1 https://g/x.git /tmp/x', LINUX), ['/tmp/x']);
  assert.deepEqual(paths('git clone -b main https://g/x.git /tmp/x', LINUX), ['/tmp/x']);
  assert.deepEqual(paths('git clone -b main https://g/x.git "$TMPDIR/x"', LINUX), []);
  assert.deepEqual(paths('git clone --separate-git-dir=/tmp/g https://g/x.git "$TMPDIR/x"', LINUX), ['/tmp/g']);
});

test('w6022 review: a parse that throws notes nothing and logs nothing (the hook never breaks a tool call)', async () => {
  const lines: string[] = [];
  const env = new Proxy({} as Record<string, string | undefined>, {
    get() {
      throw new Error('boom');
    },
  });
  const hook = tmpWriteHook({ root: LINUX.root, temp: LINUX.temp, sandbox: LINUX.sandbox, env, session: 's', log: (l) => lines.push(l) });
  assert.throws(() => systemTempWrites('echo hi > /tmp/x', { ...LINUX, env }));
  const out = await hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi > /tmp/x' }, cwd: LINUX.cwd } as never, undefined, { signal: new AbortController().signal });
  assert.deepEqual(out, {});
  assert.deepEqual(lines, []);
});

test('w6040 re-review: the 20 parser mismatches of its probe', () => {
  const sees = (cmd: string, ctx = LINUX) => assert.notEqual(paths(cmd, ctx).length, 0, cmd);
  const passes = (cmd: string, ctx = LINUX) => assert.deepEqual(paths(cmd, ctx), [], cmd);
  // cp -T is "no target folder", not -t: its destination is the last word
  passes('cp -T /tmp/a ./b');
  sees('cp -T ./a /tmp/b');
  // a heredoc fed to a shell runs its body, whatever wraps the shell
  for (const cmd of ["sudo bash <<'EOF'\ncp a /tmp/x\nEOF", "timeout 60 bash <<'EOF'\ncp a /tmp/x\nEOF", "cat <<'EOF' | bash\ncp a /tmp/x\nEOF"]) sees(cmd);
  passes("cat <<'EOF' > notes.md\ncp a /tmp/x\nEOF");
  // an unquoted heredoc runs its $(...) while the text is read
  sees('cat <<EOF > notes.md\n$(cp a /tmp/x)\nEOF');
  passes("cat <<'EOF' > notes.md\n$(cp a /tmp/x)\nEOF");
  // git: worktree add -b, global -c, -C into a temp folder
  sees('git worktree add -b topic /tmp/wt');
  sees('git -c core.autocrlf=false clone https://x/y.git /tmp/y');
  sees('git -C /tmp/y commit -m x');
  passes('git -C /tmp/y log --oneline');
  passes('git worktree add -b topic ../wt');
  // in-place edits, find -delete, archives
  sees('sed -i "s/a/b/" /tmp/conf');
  sees("perl -pi -e 's/a/b/' /tmp/conf");
  passes("sed 's/a/b/' /tmp/conf");
  sees('find /tmp/old -name "*.log" -delete');
  passes('find /tmp/old -name "*.log"');
  sees('zip -r /tmp/out.zip .');
  sees('7z a /tmp/out.7z .');
  sees('7z x a.7z -o/tmp/out');
  // tools' own output folders
  sees('pip install --target /tmp/site x');
  sees('pip3 install -t /tmp/site x');
  sees('gh run download 123 -D /tmp/art');
  sees('gh run download 123 --dir /tmp/art');
  // pointing the temp variables at a system temp folder
  sees('TMPDIR=/tmp npm ci');
  sees('export TMPDIR=/tmp');
  passes('TMPDIR="$TMPDIR/x" npm ci');
  sees("$env:TEMP = 'C:\\Windows\\Temp'", WIN);
  // PowerShell archives, transcripts and .NET file calls
  sees("Compress-Archive -Path . -DestinationPath 'C:\\Windows\\Temp\\a.zip'", WIN);
  sees("Expand-Archive a.zip -DestinationPath C:\\Users\\loth\\AppData\\Local\\Temp\\a", WIN);
  sees('Start-Transcript C:\\Users\\loth\\AppData\\Local\\Temp\\t.txt', WIN);
  sees("[IO.File]::WriteAllText('C:\\Windows\\Temp\\x.txt', 'hi')", WIN);
  sees("[System.IO.Directory]::CreateDirectory('C:\\Windows\\Temp\\d')", WIN);
  passes("[IO.File]::ReadAllText('C:\\Windows\\Temp\\x.txt')", WIN);
  // macOS screencapture writes its file
  sees('screencapture -x /tmp/shot.png', MAC);
});

test('w6050: the PreToolUse guard refuses a temp write when tmpWriteEnforce is on, and lets it run when it is not', async () => {
  const run = async (g: ReturnType<typeof sandboxGuard>, command: string, tool = 'Bash') => {
    const r = (await g({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, tool_use_id: 'x', session_id: 's', transcript_path: '', cwd: LINUX.cwd } as never, 'x', { signal: new AbortController().signal })) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    return r.hookSpecificOutput;
  };
  const base = { sandboxId: 'slot3', sandboxPath: LINUX.sandbox!, protectedPaths: ['/home/biscuit/mainrepo'], workerRoot: LINUX.root, env: LINUX.env, home: LINUX.home };
  const on = sandboxGuard({ ...base, tmpWriteEnforce: true });
  const warn = sandboxGuard({ ...base, tmpWriteEnforce: false });
  const denied = await run(on, 'git show HEAD:server/x.ts > /tmp/bq_head.ts');
  assert.equal(denied?.permissionDecision, 'deny');
  assert.equal(denied?.permissionDecisionReason, checkSystemTempWrite('git show HEAD:server/x.ts > /tmp/bq_head.ts', LINUX));
  assert.equal((await run(on, 'Set-Content -Path /tmp/x.txt -Value hi', 'PowerShell'))?.permissionDecision, 'deny');
  assert.equal((await run(warn, 'git show HEAD:server/x.ts > /tmp/bq_head.ts'))?.permissionDecision, undefined);
  // the worker's own temp folder, reads of /tmp and text that only names /tmp all run
  for (const cmd of ['git show HEAD:server/x.ts > "$TMPDIR/bq_head.ts"', 'cat /tmp/x', 'ls /tmp', 'echo "never write /tmp/x"', 'grep -rn /tmp server'])
    assert.equal((await run(on, cmd))?.permissionDecision, undefined, cmd);
});

test("w6050: real temp writes from workers' transcripts (Nov 12-26) are all seen, and everyday reads of /tmp are not", () => {
  for (const cmd of [
    'git show HEAD:machine/benchQueue.ts > /tmp/bq_head.ts 2>/dev/null || true',
    `for f in a b; do awk '/x/{p=1} p{print}' "$f"; done > /tmp/readers_dump.txt 2>/dev/null`,
    "git diff --name-only a b -- 'Assets/Scripts/NetworkOperations' | sort > /tmp/x_changed.txt 2>/dev/null",
    'git merge-tree --write-tree --merge-base=$c^1 origin/pre-1.0 $c > /tmp/mt_$c.txt; echo rc=$?',
    "mkdir -p /tmp/mapw && cat > /tmp/mapw/ff1.py <<'EOF'\nimport re\nEOF",
    'git diff main -- server/opsWorker.ts > /tmp/tl.diff 2>&1; wc -l /tmp/tl.diff',
  ])
    assert.notEqual(paths(cmd, LINUX).length, 0, cmd);
  for (const cmd of [
    'cat /tmp/x', 'ls -la /tmp', 'wc -l /tmp/tl.diff', 'diff /tmp/a b', 'tar -tzf /tmp/a.tgz', 'tar -czf "$TMPDIR/a.tgz" /tmp/src',
    'cp /tmp/a "$TMPDIR/b"', 'find /tmp -name "*.log" -mtime +1', 'export PATH=/tmp/bin:$PATH', 'zip -sf /tmp/a.zip', 'git -C /tmp/y status',
    'unzip -l /tmp/a.zip', '7z l /tmp/a.7z', 'echo hi > "$UNSET_VAR/x"',
  ])
    assert.deepEqual(paths(cmd, LINUX), [], cmd);
});

test("w7771: in Git Bash on Windows /tmp is judged as the folder its mount names (cygpath -w /tmp): inside ffw it passes, a real system temp folder is still refused", () => {
  let asked = 0;
  const at = (dir: string | undefined): TmpWriteContext => ({ ...WIN, shell: 'Bash', bashTmp: () => (asked++, dir) });
  // Loth2800 (LothDesktop) 2026-12-02 18:50Z: the mount is shared by every bash of the machine, on the first MSYS process's ffa-<session>
  const own = at('V:\\ffw\\tmp\\ffa-3');
  const other = at('V:\\ffw\\tmp\\ffa-f97ef858');
  for (const ctx of [own, other])
    for (const cmd of ['rm -f /tmp/x', 'echo hi > /tmp/x', 'mkdir -p /tmp/leg-1 && cp a /tmp/leg-1/', 'rm -f "/tmp"/x.png', 'touch /tmp', 'bash -c "rm -f /tmp/x"'])
      assert.deepEqual(paths(cmd, ctx), [], cmd);
  // the mount outside the worker root (a first MSYS process started outside ffw: AppData temp, or C:\tmp, PowerShell's /tmp): not mapped, refused
  for (const m of ['C:\\Users\\loth\\AppData\\Local\\Temp', 'C:\\tmp', 'V:\\ffw-other\\tmp'])
    for (const cmd of ['rm -f /tmp/x', 'cd /tmp && rm -f x', 'bash -c "rm -f /tmp/x"']) assert.notEqual(paths(cmd, at(m)).length, 0, `${m}: ${cmd}`);
  // the mount cannot be read, or reads as no drive path: /tmp is judged as /tmp
  for (const ctx of [at(undefined), at('/tmp'), { ...WIN, shell: 'Bash' }]) assert.notEqual(paths('rm -f /tmp/x', ctx).length, 0);
  // not this shell's TMP: a shell whose TMP is inside ffw while the mount is AppData temp is still refused
  assert.notEqual(paths('rm -f /tmp/x', at('C:\\Users\\loth\\AppData\\Local\\Temp')).length, 0);
  // a nested cmd or PowerShell string: its /tmp is <drive>:/tmp, not the mount
  for (const cmd of ['powershell -Command "Remove-Item /tmp/x"', 'pwsh -c "New-Item /tmp/x"', 'cmd /c "echo hi > /tmp/x"']) assert.notEqual(paths(cmd, own).length, 0, cmd);
  // PowerShell, no shell named, Linux and macOS: /tmp is unchanged
  assert.notEqual(paths('Remove-Item /tmp/x', { ...own, shell: 'PowerShell' }).length, 0);
  assert.notEqual(paths('rm -f /tmp/x', { ...own, shell: undefined }).length, 0, 'no shell named: unchanged');
  assert.notEqual(paths('rm -f /tmp/x', { ...LINUX, shell: 'Bash', bashTmp: () => '/home/x' }).length, 0);
  assert.notEqual(paths('rm -f /tmp/x', { ...MAC, shell: 'Bash' }).length, 0);
  // the other system temp folders stay refused in Git Bash
  for (const cmd of ['rm -f /var/tmp/x', 'echo > C:/Windows/Temp/x', 'rm -f C:/Users/loth/AppData/Local/Temp/x', 'rm -f /tmpfoo/x/../../tmp/y']) assert.notEqual(paths(cmd, own).length, 0, cmd);
  // asked only when a command names /tmp
  asked = 0;
  paths('echo hi > V:/ffw/tmp/ffa-3/x && rm -f /var/tmp/x', own);
  assert.equal(asked, 0);
});

test('w7771: the PreToolUse guard on Windows lets Bash delete in /tmp when its mount is inside ffw, and still refuses PowerShell /tmp, AppData temp and an unreadable or AppData mount', async () => {
  let mount: string | undefined = 'V:\\ffw\\tmp\\ffa-f97ef858';
  const run = async (command: string, tool = 'Bash') => {
    const g = sandboxGuard({ sandboxId: 'slot5', sandboxPath: WIN.sandbox!, protectedPaths: ['V:\\ffw\\repo'], workerRoot: WIN.root, env: WIN.env, home: WIN.home, tmpWriteEnforce: true, platform: 'win32', gitBashTmp: () => mount });
    const r = (await g({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command }, tool_use_id: 'x', session_id: 's', transcript_path: '', cwd: WIN.cwd } as never, 'x', { signal: new AbortController().signal })) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    return r.hookSpecificOutput?.permissionDecisionReason ?? '';
  };
  for (const cmd of ['rm -f /tmp/x', 'echo hi > /tmp/leg-1/out.txt', 'cd /tmp && rm -f x.png']) assert.equal(await run(cmd), '', cmd);
  assert.match(await run('Remove-Item /tmp/x', 'PowerShell'), /system temp folder/);
  assert.match(await run('echo hi > C:/Users/loth/AppData/Local/Temp/x'), /system temp folder/);
  mount = 'C:\\Users\\loth\\AppData\\Local\\Temp';
  assert.match(await run('rm -f /tmp/x'), /system temp folder/);
  mount = undefined;
  assert.match(await run('rm -f /tmp/x'), /system temp folder/);
});

test('w8269: a git command that writes, run after cd into a system temp folder, is judged a write there (LothDesktop 2026-12-04: cd /tmp/ff && git switch ran in another session clone)', () => {
  for (const ctx of [LINUX, MAC]) {
    assert.deepEqual(paths('cd /tmp/ff && git switch -c w8259-runner-copy-walk', ctx), ['/tmp/ff']);
    assert.deepEqual(paths('cd /tmp/ff; git -c user.name=x commit -m y', ctx), ['/tmp/ff']);
    // reads stay reads, and a clone of one's own is fine
    for (const cmd of ['cd /tmp/ff && git status', 'cd /tmp/ff && git log -1', 'cd "$TMPDIR/ff" && git switch -c x', 'cd /tmp && cd "$TMPDIR/ff" && git commit -m y'])
      assert.deepEqual(paths(cmd, ctx), [], cmd);
  }
  // with -C the folder -C names is judged (w6040), once
  assert.deepEqual(paths('cd /tmp && git -C /tmp/ff switch -c x', LINUX), ['/tmp/ff']);
});

test("w11505: a shell write into the temp root outside the worker's own folder is seen on every OS; its own, its sandbox and the shared names pass", () => {
  const other = (cmd: string, ctx: TmpWriteContext) => otherTempWrites(cmd, ctx).length;
  for (const [ctx, tmp] of [[LINUX, '/home/biscuit/ffw/tmp'], [MAC, '/Users/ben/ffw/tmp']] as const) {
    for (const bad of [`echo x > ${tmp}/ffa-9/a`, `mkdir -p ${tmp}/p5`, `cp a.txt ${tmp}/agent15/`, `cd ${tmp} && echo x > note`, `git clone -q https://github.com/a/b ${tmp}/b`, 'echo x > "$TMPDIR/../p5"', `rm -rf ${tmp}/ffa-9/x`])
      assert.ok(other(bad, ctx) > 0, bad);
    for (const ok of ['echo x > "$TMPDIR/a"', `echo x > ${ctx.temp}/a`, 'echo x > ./tmp/a', `cat ${tmp}/ffa-9/a`, `ls ${tmp}`, `echo x >> ${tmp}/bench-status/s`, 'echo x > /home/other/tmp/ffa-9/a', `echo x > ${tmp}/editor-${ctx.sandbox!.split('/').pop()}/a`])
      assert.equal(other(ok, ctx), 0, ok);
  }
  for (const bad of ['echo x > V:/ffw/tmp/agent15/a', 'mkdir -p /v/ffw/tmp/agent15', 'echo x > "v:\\FFW\\tmp\\ffa-9\\a"']) assert.ok(other(bad, WIN) > 0, bad);
  assert.ok(other('Set-Content -Path V:\\ffw\\tmp\\p5\\a -Value x', { ...WIN, shell: 'PowerShell' }) > 0);
  for (const ok of ['echo x > V:/ffw/tmp/ffa-3/a', 'echo x > V:/ffw/tmp/unity/a', 'cat V:/ffw/tmp/ffa-9/a']) assert.equal(other(ok, WIN), 0, ok);
});

test('w11505: inOtherTemp judges nothing for a worker with no folder of its own (the system-temp fallback)', () => {
  assert.equal(inOtherTemp('/tmp/x', { temp: '/tmp' }), false);
  assert.equal(inOtherTemp('/r/tmp/x', { temp: undefined }), false);
  assert.equal(inOtherTemp('/r/tmp/ffa-2/x', { temp: '/r/tmp/ffa-1' }), true);
  assert.equal(inOtherTemp('/r/tmp/ffa-12/x', { temp: '/r/tmp/ffa-1' }), true, 'a longer name is another folder');
  assert.equal(inOtherTemp('/r/tmp', { temp: '/r/tmp/ffa-1' }), true, 'the root itself: a copy into it lands beside the folders');
});

test('w11505: the refusal names the own folder and asks nobody', () => {
  const m = checkOtherTempWrite('echo x > /Users/ben/ffw/tmp/p5', MAC);
  assert.match(m!, /^Refused: .*\/Users\/ben\/ffw\/tmp\/p5/);
  assert.match(m!, /Your temp folder is \/Users\/ben\/ffw\/tmp\/ffa-2:/);
  assert.match(m!, /nobody needs to be asked/);
});

test('w11505: the guard refuses only under "on", for shell, Write and Edit', async () => {
  const base = { sandboxId: 'slot1', sandboxPath: MAC.sandbox!, protectedPaths: ['/Users/ben/ffw/repo'], workerRoot: MAC.root, home: MAC.home, tmpWriteEnforce: true };
  const run = async (mode: string | undefined, tool_name: string, tool_input: object) => {
    const g = sandboxGuard({ ...base, env: { ...MAC.env, ...(mode ? { [OWN_TEMP_VAR]: mode } : {}) } } as Parameters<typeof sandboxGuard>[0]);
    return JSON.stringify(await g({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: MAC.sandbox } as never, 't', { signal: new AbortController().signal }));
  };
  const cmd = { command: 'echo x > /Users/ben/ffw/tmp/p5/a' };
  assert.match(await run('on', 'Bash', cmd), /own temp folder/);
  for (const m of ['warn', undefined]) assert.doesNotMatch(await run(m, 'Bash', cmd), /"deny"/);
  assert.match(await run('on', 'Edit', { file_path: '/Users/ben/ffw/tmp/ffa-9/a', old_string: 'a', new_string: 'b' }), /Your temp folder is \/Users\/ben\/ffw\/tmp\/ffa-2/);
  assert.match(await run('on', 'Write', { file_path: '/Users/ben/ffw/tmp/ffa-9/a', content: 'a' }), /[Yy]our (own )?temp folder/);
  assert.doesNotMatch(await run('on', 'Write', { file_path: '/Users/ben/ffw/tmp/ffa-2/a', content: 'a' }), /"deny"/);
});

test('w11505: under "warn" the hook notes and logs the write; without the setting it says nothing', async () => {
  const logs: string[] = [];
  const hook = (mode?: string) => tmpWriteHook({ root: MAC.root, temp: MAC.temp, sandbox: MAC.sandbox, session: 's1', env: { ...MAC.env, ...(mode ? { [OWN_TEMP_VAR]: mode } : {}) }, log: (l: string) => void logs.push(l) } as Parameters<typeof tmpWriteHook>[0]);
  const input = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'mkdir /Users/ben/ffw/tmp/p5' }, cwd: MAC.sandbox } as never;
  const o = { signal: new AbortController().signal };
  assert.deepEqual(await hook()(input, 't', o), {});
  assert.deepEqual(logs, []);
  assert.match(JSON.stringify(await hook('warn')(input, 't', o)), /Warn-only for now/);
  assert.match(logs.join(), /own temp \(w11505, warn\): s1 Bash: .*\/tmp\/p5/);
});

test("w11505: a refusal by the OS in another temp place gets a line naming the own folder; other failures get none", async () => {
  assert.match(closedTempHint('mktemp: mkstemp failed on /var/folders/ab/cd/T/tmp.x: Operation not permitted', MAC)!, /Your temp folder is \/Users\/ben\/ffw\/tmp\/ffa-2/);
  assert.match(closedTempHint("PermissionError: [Errno 13] Permission denied: 'V:\\\\ffw\\\\tmp\\\\ffa-9\\\\a'", WIN)!, /ffa-3/);
  assert.equal(closedTempHint('cat: /Users/ben/secret: Operation not permitted', MAC), undefined);
  assert.equal(closedTempHint('ls: /tmp/x: No such file or directory', MAC), undefined);
  assert.equal(closedTempHint('/Users/ben/ffw/tmp/ffa-2/a: Permission denied', MAC), undefined);
  const h = closedTempHook({ temp: MAC.temp, sandbox: MAC.sandbox, env: { [OWN_TEMP_VAR]: 'on' } });
  for (const mode of ['warn', undefined])
    assert.deepEqual(await closedTempHook({ temp: MAC.temp, env: { [OWN_TEMP_VAR]: mode } })({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'touch: /private/tmp/x: Operation not permitted' } as never, 't', { signal: new AbortController().signal }), {}, 'off and warn close nothing');
  assert.equal(closedTempHint('/var/folders/a/b/C/foo: Operation not permitted', MAC), undefined, 'the cache folder stays open');
  const o = { signal: new AbortController().signal };
  assert.match(JSON.stringify(await h({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'touch: /private/tmp/x: Operation not permitted' } as never, 't', o)), /ffa-2/);
  assert.deepEqual(await h({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'exit 1' } as never, 't', o), {});
});

test('w11505: popd leaves the folder unknown, and git that only reads another worker\'s clone passes', () => {
  const peer = '/Users/ben/ffw/tmp/ffa-9';
  assert.equal(checkOtherTempWrite(`pushd ${peer}; ls; popd; echo x > y.txt`, MAC), undefined);
  for (const c of ['stash list', 'notes show', 'submodule status']) {
    assert.equal(checkOtherTempWrite(`git -C ${peer}/r ${c}`, MAC), undefined, c);
    assert.equal(checkOtherTempWrite(`cd ${peer}/r && git ${c}`, MAC), undefined, c);
  }
  assert.ok(checkOtherTempWrite(`git -C ${peer}/r stash`, MAC));
  assert.ok(checkOtherTempWrite(`cd ${peer}/r && git stash pop`, MAC));
});
