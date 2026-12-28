/**
 * The mark on every git a daemon starts itself, and the setting for what such a git left behind (w11147). On BEAST on 2026-12-24
 * a light folder's delete check fetched a repository that had grown by 11 GB (machine/lightFolders.ts), was given 60 s, and ran
 * again at every later delete. execFile's timeout ends the program it started and nothing else: on Windows (TerminateProcess)
 * git gets no chance to end its own helpers, so `git remote-https`, `fetch-pack` and `index-pack` downloaded on with nobody
 * waiting: six of them held 23.5 GB. Git for Windows' git.exe is itself a launcher of the real one, so what a timeout ends may
 * be the launcher alone. Nothing is ended at the timeout itself: a caller gets its answer at once, as ever, and
 * machine/abandonedGit.ts finds what is left within about 15 minutes, by proof a moment after a kill cannot give.
 *
 * FF_ABANDONED_GIT (daemon.json "env"): end ends it; so does no setting, once the daemon has made a day of looks that only log; log only writes to the log what would be ended; off neither
 * looks nor ends. What a cut-off fetch left on the disk (machine/gitLeftFiles.ts) has its own: FF_ABANDONED_GIT_FILES=log only names
 * it; delete, or no setting where abandoned git is ended, deletes the unfinished pack files after a first day of its own that only logs.
 * None goes before it is 7 days old; FF_ABANDONED_GIT_DAYS can only keep them longer (server/gitRetention.ts, w11739).
 */
import { perProject } from './projectRun.ts';

export type AbandonedGitMode = 'off' | 'log' | 'end';

export const ABANDONED_GIT_DEFAULT: AbandonedGitMode = 'end';

export const abandonedGitMode = (v: string | undefined = process.env.FF_ABANDONED_GIT): AbandonedGitMode => (v === undefined || v === '' ? ABANDONED_GIT_DEFAULT : v === 'off' || v === 'end' ? v : 'log');

/** Unset (an empty value is not): files are deleted where abandoned processes are ended, so a computer set to `log` or `off` for those deletes nothing either. */
export const abandonedGitFilesMode = (v: string | undefined = process.env.FF_ABANDONED_GIT_FILES, processes: AbandonedGitMode = abandonedGitMode()): 'log' | 'delete' =>
  v === 'delete' || (v === undefined && processes === 'end') ? 'delete' : 'log';

/** daemon.json's `env` as it reaches the process: text only, but `FF_ABANDONED_GIT: false` must not be dropped, since unset means end. */
export const daemonJsonEnv = (env: Record<string, unknown> | undefined): [string, string][] =>
  Object.entries(env ?? {}).flatMap(([k, v]): [string, string][] => (typeof v === 'string' ? [[k, v]] : /^FF_ABANDON/i.test(k) ? [[k, String(v) || 'log']] : []));

/** Names that look like these settings and are none: a misspelt off switch leaves the default on. Only Windows ignores a name's case. */
export const strayAbandonedGitKeys = (env: NodeJS.ProcessEnv, windows = process.platform === 'win32'): string[] => Object.keys(env).filter((k) => /^FF_ABANDON/i.test(k) && !/^FF_ABANDONED_GIT(_FILES|_DAYS)?$/.test(windows ? k.toUpperCase() : k));

/**
 * The mark of one daemon: its install folder, or the daemon's own folder where two daemons share an install (fullChildConfig), so that
 * neither takes the other's git. Plain ASCII with no space in it: ps on macOS prints an environment with nothing between its values
 * but spaces, and Linux's is read byte by byte.
 */
export const gitMark = (cfg: { root?: string; sharedRoot?: boolean; appDir?: string }): string | undefined =>
  (cfg.sharedRoot ? cfg.appDir : cfg.root)?.replace(/[^\x21-\x24\x26-\x7e]/gu, encodeURIComponent);

/** In the environment of every git a daemon starts itself: that daemon's gitMark. What git starts inherits it. */
export const DAEMON_GIT_ENV = 'FF_DAEMON_GIT';

const owner = perProject<string>();
/** The daemon, at start: mark the git programs run() starts as its own (gitMark). undefined: no mark. */
export function markDaemonGit(mark: string | undefined) {
  owner.now = mark;
}
export const daemonGitOwner = (): string | undefined => owner.now;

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
