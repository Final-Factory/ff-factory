/**
 * The mark on every git a daemon starts itself, and the setting for what such a git left behind (w11147). On BEAST on 2026-12-24
 * a light folder's delete check fetched a repository that had grown by 11 GB (machine/lightFolders.ts), was given 60 s, and ran
 * again at every later delete. execFile's timeout ends the program it started and nothing else: on Windows (TerminateProcess)
 * git gets no chance to end its own helpers, so `git remote-https`, `fetch-pack` and `index-pack` downloaded on with nobody
 * waiting: six of them held 23.5 GB. Git for Windows' git.exe is itself a launcher of the real one, so what a timeout ends may
 * be the launcher alone. Nothing is ended at the timeout itself: a caller gets its answer at once, as ever, and
 * machine/abandonedGit.ts finds what is left within 15 minutes, by proof a moment after a kill cannot give.
 *
 * FF_ABANDONED_GIT (daemon.json "env"): log (the default) only writes to the log what would be ended; end ends it; off neither
 * looks nor ends.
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

/** FF_END_LIST ("pid:startMs,..."): ends each that is still the process that started then; "pid answer" a line. */
const LIST_PS = String.raw`$ErrorActionPreference = 'Stop'
${END_ONE}
foreach ($x in $env:FF_END_LIST.Split(',')) { $a = $x.Split(':'); '{0} {1}' -f $a[0], (End-One ([int]$a[0]) ([long]$a[1])) }`;

const encoded = (s: string): string[] => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(s, 'utf16le').toString('base64')];
export const LIST_ARGS = encoded(LIST_PS);
