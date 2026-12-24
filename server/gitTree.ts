/**
 * A git FF Factory started and ran out of time on ends with the helpers it started (w11147). On BEAST on 2026-12-24 a light
 * folder's delete check fetched a repository that had grown by 11 GB (machine/lightFolders.ts), was given 60 s, and ran again
 * at every later delete. execFile's timeout ends the program it started and nothing else: on Windows (TerminateProcess) git
 * gets no chance to end its own helpers, so `git remote-https`, `fetch-pack` and `index-pack` downloaded on with nobody
 * waiting: six of them held 23.5 GB. Measured there with a silent local server: git ended at the timeout, its two helpers ran on.
 * Git for Windows' git.exe is itself a launcher of the real one, so what a timeout ends may be the launcher alone.
 *
 * FF_ABANDONED_GIT (daemon.json "env") says what happens to such helpers, here and in the finder (machine/abandonedGit.ts):
 * - log (the default): only written to the log, as what would be ended; the program itself ends at its timeout, as ever.
 * - end: ended.
 * - off: neither looked for nor ended.
 *
 * A helper is ended only when it is a git program, started by git after its parent started (Windows never clears a parent's
 * pid, so a pid used again would otherwise make a stranger a child), and the process handle opened to end it has that same
 * start time. A git that is meant to outlive its starter (fsmonitor, maintenance, gc) is left be.
 */
export type AbandonedGitMode = 'off' | 'log' | 'end';

export const ABANDONED_GIT_DEFAULT: AbandonedGitMode = 'log';

export const abandonedGitMode = (v: string | undefined = process.env.FF_ABANDONED_GIT): AbandonedGitMode => (v === 'off' || v === 'log' || v === 'end' ? v : ABANDONED_GIT_DEFAULT);

/** In the environment of every git a daemon starts itself: that daemon's install folder. What git starts inherits it. */
export const DAEMON_GIT_ENV = 'FF_DAEMON_GIT';

let owner: string | undefined;
/** The daemon, at start: mark the git programs run() starts as its own (its install folder). undefined: no mark. */
export function markDaemonGit(root: string | undefined) {
  owner = root;
}
export const daemonGitOwner = (): string | undefined => owner;

/** How long the helpers' look and end may take before the program alone is ended. PowerShell takes 1 to 3 s, far longer on a loaded BEAST. */
export const TREE_WAIT_MS = 20_000;

/** Ends the process `$id` only if it started at `$ms`: the handle is opened first, so the pid cannot change hands in between. */
const END_ONE = String.raw`function End-One([int]$id, [long]$ms) {
  try {
    $p = [Diagnostics.Process]::GetProcessById($id)
    $null = $p.Handle
    if ([Math]::Abs([DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds() - $ms) -gt 5) { return 'kept: another process has its pid now' }
    $p.Kill()
    return 'ended'
  } catch [ArgumentException] { return 'gone already' } catch { return 'not ended: ' + $_.Exception.Message }
}`;

/** The git helpers below FF_TREE_PID, one line each; FF_TREE_END=1 ends them. Never the program itself. */
const TREE_PS = String.raw`$ErrorActionPreference = 'Stop'
${END_ONE}
$all = @(Get-CimInstance Win32_Process | Where-Object { $_.CreationDate })
$kids = @{}
foreach ($p in $all) { $k = [string]$p.ParentProcessId; if (-not $kids[$k]) { $kids[$k] = @() }; $kids[$k] += $p }
$todo = @($all | Where-Object { $_.ProcessId -eq [int]$env:FF_TREE_PID })
while ($todo.Count) {
  $next = @()
  foreach ($up in $todo) {
    foreach ($c in @($kids[[string]$up.ProcessId])) {
      if (-not $c -or $c.CreationDate -lt $up.CreationDate -or $c.ProcessId -eq $up.ProcessId) { continue }
      if ($c.Name -notmatch '^git(-[a-z-]+)?\.exe$' -or -not $c.CommandLine -or $c.CommandLine -match '\s(fsmonitor--daemon|maintenance|gc)(\s|$)') { continue }
      $next += $c
      $ms = [DateTimeOffset]::new($c.CreationDate).ToUnixTimeMilliseconds()
      $did = if ($env:FF_TREE_END -eq '1') { End-One $c.ProcessId $ms } else { 'would be ended' }
      $what = if ($c.CommandLine -match '\s(remote-[a-z]+|fetch-pack|index-pack|unpack-objects|rev-list)(\s|$)') { $matches[1] } else { $c.Name }
      '{0} pid {1}, {2} MB in RAM ({3} MB private): {4}' -f $what, $c.ProcessId, [int]($c.WorkingSetSize / 1MB), [int]($c.PrivatePageCount / 1MB), $did
    }
  }
  $todo = $next
}`;

/** FF_END_LIST ("pid:startMs,..."): ends each that is still the process that started then; "pid answer" a line. */
const LIST_PS = String.raw`$ErrorActionPreference = 'Stop'
${END_ONE}
foreach ($x in $env:FF_END_LIST.Split(',')) { $a = $x.Split(':'); '{0} {1}' -f $a[0], (End-One ([int]$a[0]) ([long]$a[1])) }`;

const encoded = (s: string): string[] => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(s, 'utf16le').toString('base64')];
export const LIST_ARGS = encoded(LIST_PS);

/**
 * execFile for a program whose helpers are to end with it. Answers { child, stop }: stop is what an abort calls. Plain
 * JavaScript, as groupExec is, so the spawn thread runs the same code (server/spawnThread.ts).
 */
export const TREE_EXEC_JS = `const TREE_ARGS = ${JSON.stringify(encoded(TREE_PS))};
function treeExec(execFile, cmd, args, opts, done, note) {
  const { tree, timeout, ...rest } = opts;
  let timedOut = false;
  let over = false;
  let stopping = false;
  let timer = null;
  const child = execFile(cmd, args, rest, (err, stdout, stderr) => {
    over = true;
    if (timer) clearTimeout(timer);
    // The answer a plain execFile gives a program its timeout ended, however this one was ended.
    if (err && timedOut) err = Object.assign(new Error(err.message), { code: null, signal: 'SIGTERM', killed: true });
    done(err, stdout, stderr);
  });
  const stop = () => {
    if (over || stopping) return;
    stopping = true;
    let ended = false;
    const last = () => {
      if (ended) return;
      ended = true;
      clearTimeout(wait);
      if (!over) child.kill();
    };
    const wait = setTimeout(() => {
      note('abandoned git: the helpers of pid ' + child.pid + ' could not be looked up in time; only the program itself is ended (w11147)');
      last();
    }, ${TREE_WAIT_MS});
    try {
      execFile('powershell.exe', TREE_ARGS, { windowsHide: true, timeout: ${TREE_WAIT_MS}, env: { ...process.env, FF_TREE_PID: String(child.pid), FF_TREE_END: tree === 'end' ? '1' : '0' } }, (e, out) => {
        for (const l of String(out || '').split(/\\r?\\n/)) if (l.trim()) note('abandoned git: a git that ran out of time (pid ' + child.pid + ') left ' + l.trim() + ' (w11147)');
        last();
      });
    } catch (e) {
      last();
    }
  };
  if (timeout > 0 && child.pid) timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
  return { child, stop };
}`;
