import os from 'node:os';
import path from 'node:path';
import { flatten, normPath, pathSpellings, shellWords, spellingsRegex, splitShell, GIT_READ_ONLY } from './mainCloneGuard.ts';
import { DAEMON_NODE_FOLDER } from './agentNodePin.ts';
import { AGENT_PYTHON_FOLDER, DAEMON_PYTHON_FOLDER } from './daemonPythonPin.ts';
import { DAEMON_GIT_LFS_FOLDER } from './gitLfsPin.ts';
import { DAEMON_AGY_FOLDER, DAEMON_GH_FOLDER, DAEMON_GITLEAKS_FOLDER, DAEMON_SHELLCHECK_FOLDER, DAEMON_UV_FOLDER } from './uvGhPin.ts';
import { DAEMON_RUST_FOLDER } from './rustPin.ts';
import { globBase, mayList, readProblem, realReadFs, type ReadCtx, type ReadFs, type SecretRules } from './secretGuard.ts';

/**
 * w3670 (lothsahn, 2026-11-08: "Please give workers read only access to the logs and other reasonable daemon files it might ever
 * need"): a machine worker READS its daemon's diagnostic files, and nothing else there. The daemon's folder stays a protected
 * path of sandboxGuard (server/guard.ts): Write and Edit there are refused, and so is every shell command naming it that is not a
 * plain read of an allowed file below. w3650's worker on LothDesktop could not `tail` D:\work\ffw\daemon\logs\daemon.log.
 *
 * The daemon's folder is appDirOf(m) (shared/types.ts): `<host>\daemon` on a Windows worker install (D:\work\ffw\daemon on
 * LothDesktop, F:\ffw\daemon on BEAST; scripts/worker/worker.ts layoutOf), `<root>/daemon` or ~/.ff-factory on a Mac. What a
 * worker may read there is an allow-list (DAEMON_READ_ALLOW); the rest of it stays closed, and so does the install's secrets
 * folder (secrets/machine-token, the machine credential). Closed on purpose, because each can hold a secret or another
 * worker's words:
 *   - daemon.json (and daemon.json.*): the daemon's config; an install that is not a worker root keeps the machine `token` in it
 *     (server/machineDeploy.ts);
 *   - gh-app/: GitHub App installation tokens (machine/ghApp.ts tokens.json);
 *   - hosts/: each agent host's commands and output (machine/agentHost.ts in.jsonl, out.jsonl): other workers' conversations;
 *   - agents/: standing agents' own folders; max-events.jsonl: Discord events for Max; update/*.bundle: a git bundle (code, no
 *     secret, but not a diagnostic: read src/ instead);
 *   - <host>/secrets and <root>/secrets: the machine credential.
 * Like the rest of the guard this is a seatbelt (a script or python reading the file is the instructions' job).
 */

/** Below the daemon's folder: what a worker may read (a folder covers all below it). */
export const DAEMON_READ_ALLOW = [
  // Its logs: daemon.log, daemon.err.log and their rolled copies (daemon.log.<UTC stamp>.gz), supervisor.log, update-job.log,
  // before-migration/ (machine/logRetention.ts, machine/selfUpdate.ts updateFiles). The daemon masks secret values in its log.
  'logs',
  // The code that ran: the worker install's checkout (src) and the older deploys' copy (app) (server/machineDeploy*.ts).
  'src',
  'app',
  // On Linux, the folder `app` links to (scripts/worker/linuxCode.ts, w6434): given back whole, so the code an update renames
  // in stays readable to runs already going under Landlock.
  'code',
  // The last self-update's job and result (machine/selfUpdate.ts UpdateJob: ids, commits, phases, no secret).
  'update/job.json',
  'update/result.json',
  // State and settings with no secret: the sandbox pool, pause, a person playing, clean-up settings, facts and log, what was
  // published, the spare root.json, the outside-folder watch, Firefox, the Windows supervisor script, the Unity slot mailbox.
  'sandboxes.json',
  'pause.json',
  'person-play.json',
  'cleanup.json',
  'cleanup-facts.json',
  'cleanup-log.jsonl',
  'cleanup-state.json',
  // w8091: the last du-style disk breakdown (folder sizes, counts, times; secret folders as a count only, never by name; machine/diskUsage.ts).
  'disk-usage.json',
  'published.jsonl',
  'outside-watch.json',
  'firefox.json',
  'run-daemon.ps1',
  'unity-slots',
];

/** Beside the daemon's folder, in the install's host folder (scripts/worker/driveRoot.ts HOST_FILES): no secret. */
export const HOST_READ_ALLOW = ['devdrive.json', 'moved.json'];

/**
 * What the worker fences (macOS Seatbelt, Linux Landlock, the Windows No-Read-Up label) give back to reads in the daemon's
 * folder (w5546): the guard's list above, plus what workers run or their tools read there: the gh shim's folder
 * (gh-app/bin; never gh-app/tokens.json, w5547) and the Unity MCP server's status files (unity-mcp, machine/unityMcp.ts).
 * root.json and its spare (root-backup.json) are closed since w5546 (lothsahn: "...and root.json").
 * The daemon's node (w6603, agentNode.ts daemonNodeDir): the shims workers run (ff-pr, ff-leftovers, ffu-slot, the Unity slot
 * shims, the gh shim and its credential helper) start the daemon's own process.execPath, and Windows needs read access to
 * start an exe (w6655's review, measured on BEAST). Its older version's folder, kept for a rollback, is given back by the
 * older code that runs on it.
 * The daemon's Python (w6899, server/daemonPython.ts daemonPythonDir): the guard, which runs in a worker's Low process tree,
 * starts it for pr_evidence.py (machine/evidenceGate.ts trustedPython), for the same reason.
 * The pinned git-lfs of a Mac or Linux install (w6924, server/gitLfsPin.ts): first on the daemon's PATH, so a worker's git
 * runs it for every LFS file.
 * The pinned uv and gh of a Mac or Linux install (w7004, server/uvGhPin.ts), and the agents' python (w7004 step 6,
 * server/agentPython.ts): agents run them. So, on their PATH, Google's Antigravity CLI (w8014, DAEMON_AGY_FOLDER),
 * and (w8987) ShellCheck and gitleaks, which `npm run prepush` runs (DAEMON_SHELLCHECK_FOLDER, DAEMON_GITLEAKS_FOLDER).
 * The pinned Rust toolchain of a Mac or Linux install (w7224, server/rustPin.ts DAEMON_RUST_FOLDER): w7183 puts its bin first
 * on every agent's PATH (FF_PINNED_RUST_BIN), and rustc loads librustc_driver from its lib folder, so without it `rustc -V`
 * aborted in every fenced agent on m5 (dyld: file system sandbox blocked open()). Code only, no secret; read and run only.
 */
export const PINNED_TOOL_FOLDERS: readonly string[] = [DAEMON_NODE_FOLDER, DAEMON_PYTHON_FOLDER, DAEMON_GIT_LFS_FOLDER, DAEMON_UV_FOLDER, DAEMON_GH_FOLDER, DAEMON_AGY_FOLDER, DAEMON_SHELLCHECK_FOLDER, DAEMON_GITLEAKS_FOLDER, AGENT_PYTHON_FOLDER, DAEMON_RUST_FOLDER];
export const FENCE_READ_ALLOW = [...DAEMON_READ_ALLOW.filter((p) => !p.startsWith('update/')), 'update', 'gh-app/bin', 'unity-mcp', 'rpc', ...PINNED_TOOL_FOLDERS];

/**
 * What a project's daemon's workers read and run in the main install's daemon folder (`codeAppDir`): its code (`app`, w8946,
 * and the Linux folder it links to) and exactly the pinned tools' folders (w11595), which the project's daemon runs from
 * there instead of a copy of its own. Read only: nothing there is writable, and the rest of that folder stays closed.
 */
export const codeReadBack = (codeAppDir: string, join: (...p: string[]) => string = path.join): string[] => ['app', 'code', ...PINNED_TOOL_FOLDERS].map((f) => join(codeAppDir, f));

/**
 * w5957 (N5): the files in FENCE_READ_ALLOW must keep their give-back when the daemon rewrites them. A Landlock grant is by
 * inode and a Windows file made later takes its folder's No-Read-Up label, so each file there is written in place (the same
 * inode and security descriptor), or it sits in a given-back folder instead: update/ is given back whole on the fences,
 * since update/job.json and result.json are written by rename (machine/selfUpdate.ts writeJson), and its bundles hold code,
 * no secret. How each file is written, checked by server/daemonReads.test.ts against the code:
 */
export const FENCE_FILE_WRITERS: Record<string, string> = {
  'sandboxes.json': 'machine/sandboxes.ts writeJsonDurable inPlace',
  'pause.json': 'machine/pause.ts writeFileDurable inPlace',
  'person-play.json': 'machine/daemon.ts writeFileSync (truncates the same file)',
  'cleanup.json': 'machine/daemon.ts writeFileSync',
  'cleanup-facts.json': 'machine/daemon.ts writeInPlace',
  'cleanup-log.jsonl': 'server/cleanup.ts appendCleanupLog (append; its roll copies to .1 and truncates in place)',
  'cleanup-state.json': 'server/cleanup.ts writeFileSync',
  'disk-usage.json': 'machine/diskUsage.ts writeFileSync (truncates the same file)',
  'published.jsonl': 'server/published.ts appendFileSync / writeFileSync',
  'outside-watch.json': 'machine/daemon.ts writeFileSync',
  'firefox.json': 'machine/firefox.ts writeFileSync',
  'run-daemon.ps1': 'server/machineDeployWin.ts WriteAllBytes (install only)',
};

/**
 * w5957 (N6): what the fences give back in the install root's own closed daemon folder (<root>/daemon, the bench queue's
 * home since w5545), relative to the root: the bench queue, whose person.json unity-slot run reads (machine/personPlay.ts
 * personHoldReason) and whose tickets bench_queue.py reads. A folder, so files made in it later stay readable. Not
 * bench.lock: it is made and removed on every exclusive turn, so no grant made at start covers it.
 */
export const FENCE_ROOT_READ_ALLOW = ['daemon/bench.queue'];

/** FENCE_ROOT_READ_ALLOW as absolute paths under `root`. */
export const fenceRootReadBack = (root: string, join: (...p: string[]) => string = path.join): string[] => FENCE_ROOT_READ_ALLOW.map((p) => join(root, ...p.split('/')));

export interface DaemonReads {
  /** The daemon's folder (appDirOf). */
  dir: string;
  /** The worker install folder (root.json's root), whose secrets folder stays closed. */
  root?: string;
  platform?: NodeJS.Platform;
  home?: string;
  fsx?: ReadFs;
  cwd?: string;
}

const winLike = (p: string) => /^[a-zA-Z]:[\\/]/.test(p);
const join = (dir: string, rel: string) => `${dir.replace(/[\\/]+$/, '')}/${rel}`;
const parentOf = (dir: string) => dir.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '');

/** The secretGuard rules a worker's reads into the daemon's folder are judged by. */
export function daemonReadRules(r: DaemonReads): SecretRules {
  const host = parentOf(r.dir);
  return {
    deny: [r.dir, join(host, 'secrets'), ...(r.root ? [join(r.root, 'secrets')] : [])],
    allow: DAEMON_READ_ALLOW.map((a) => join(r.dir, a)),
    // Names, never contents: an ls of the daemon's folder shows daemon.json, not what it holds.
    list: [r.dir],
  };
}

function ctxOf(r: DaemonReads): ReadCtx {
  const platform = r.platform ?? (winLike(r.dir) ? 'win32' : process.platform);
  return { platform, home: r.home ?? os.homedir(), cwd: r.cwd ?? r.dir, fsx: r.fsx ?? realReadFs };
}

/** The closed-path refusal for a worker. */
const closed = (target: string, r: DaemonReads) =>
  `${target} is closed to workers: it can hold a secret (the machine credential, tokens) or other workers' words. In the daemon's folder ${r.dir} a worker reads only: ` +
  `${DAEMON_READ_ALLOW.join(', ')}; beside it ${HOST_READ_ALLOW.join(', ')} (w3670). Ask your orchestrator for anything else there.`;

/** Why a Read, Grep, Glob or LS call into the daemon's folder or a secrets folder is refused, or undefined. */
export function daemonToolProblem(targets: { path: string; kind: 'file' | 'search'; names?: true }[], r: DaemonReads): string | undefined {
  const rules = daemonReadRules(r);
  const c = ctxOf(r);
  for (const t of targets) {
    if (!t.path) continue;
    if (t.names && mayList(t.path, rules, c)) continue;
    if (readProblem(t.path, t.kind, rules, c)) return closed(t.path, r);
  }
  return undefined;
}

/** Programs that only read the files they name (and print to the shell). */
const FILE_READERS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'wc', 'zcat', 'gzcat', 'zless', 'zmore', 'strings', 'jq', 'sort', 'uniq', 'cut', 'stat', 'file', 'md5sum', 'sha256sum',
  'type', 'get-content', 'gc', 'get-item', 'gi', 'test-path', 'get-filehash', 'select-string', 'sls',
]);
/** Programs that read a whole tree when told to (grep -r), or always (rg). */
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'rg']);
/** Programs that list names: ls, find, Get-ChildItem (a tree's names, never contents). */
const LISTERS = new Set(['ls', 'dir', 'get-childitem', 'gci', 'find', 'du']);
/** What may sit beside a read of the daemon's files in one command (filters of its output, a cd, an echo). */
const BESIDE = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'echo', 'printf', 'true', 'false', 'grep', 'egrep', 'jq', 'date', 'cd', 'select-object', 'measure-object', 'out-string', 'format-list', 'format-table', 'where-object', 'select-string', 'sls', 'cat', 'less', 'more', 'zcat', 'gzcat']);
/**
 * w11785: other programs that may run beside a daemon read, since they only read too: a second `ls`, a `git log` of the worker's
 * own clone. `sed`, `awk` and `ff-leftovers` pass in the forms besideProblem names.
 */
const BESIDE_READS = new Set([...FILE_READERS, ...SEARCHERS, ...LISTERS, 'ps', 'pwd']);
/** PowerShell's names that take a `{ script }`, which runs whatever it holds on each file a listing pipes in. */
const SCRIPT_BLOCKS = new Set(['select-object', 'measure-object', 'where-object', 'format-list', 'format-table', 'out-string', 'select-string', 'sls', 'sort', 'get-content', 'gc', 'get-item', 'gi', 'cat', 'type', 'ls', 'dir', 'gci', 'get-childitem']);
/** The one block that passes: `{ $_.Length -gt 5MB -and $_.Name -like '*.gz' }`, which only compares. */
const COMPARE = String.raw`\$_(?:\.\w+)?\s+-\w+\s+(?:'[^']*'|"[^"$\x60]*"|[\w.:]+)`;
const COMPARE_BLOCK = new RegExp(String.raw`\{\s*${COMPARE}(?:\s+-(?:and|or)\s+${COMPARE})*\s*\}`, 'gi');
/** In PowerShell these read the files a listing pipes in (`gci <daemon> | Select-String x` reads daemon.json). */
const PIPED_READERS = new Set(['select-string', 'sls', 'get-content', 'gc', 'cat', 'type', 'get-item', 'gi', 'get-filehash']);
/** `awk '{print $1, $NF}'`: columns only. In any other program `>` writes, `|` and system() run. */
const AWK_COLUMNS = /^awk(?:\s+-F\s*(?:'[^']*'|"[^"$`\\]*"|[\w,:;=.-]))?\s+'\s*\{\s*print(?:\s+\$(?:\d+|NF)(?:\s*,\s*\$(?:\d+|NF))*)?\s*;?\s*\}\s*'$/;
/** `sed -n '1,5p'`, with files after it or as a filter. `$` only in single quotes: `"$p"` is a shell variable. */
const SED_LINES = /^sed\s+-n\s+(?:'(?:\d+|\$)(?:,(?:\d+|\$))?p'|"\d+(?:,\d+)?p"|\d+(?:,\d+)?p)(?=\s|$)(.*)$/s;
const REDIRECT_OUT = /\s*(?:\s\d)?>>?\s*(?:&\d|"[^"]*"|'[^']*'|[^\s"'<>&]+)$/;

/** Why flags make a reading program write, run another or read files named elsewhere; undefined when they do not. */
function flagProblem(prog: string, args: string[]): string | undefined {
  const has = (re: RegExp) => args.some((a) => re.test(a));
  if (prog === 'sort' && has(/^(?:-[a-zA-Z]*o|--o|--co)/)) return 'sort -o writes a file';
  if (['sort', 'wc', 'du'].includes(prog) && has(/^--fi/)) return `${prog} --files0-from reads files the check cannot see`;
  if (prog === 'uniq' && args.filter((a) => !a.startsWith('-')).length > 1) return 'uniq writes its second file';
  if (prog === 'less' && has(/^(?:-[a-z]*o|--log|\+)/i)) return 'less -o and + write files or run commands';
  if (prog === 'rg' && has(/^--(?:pre|hostname-bin)(?:=|$)/)) return 'rg --pre runs a program';
  if (prog === 'find' && has(FIND_REFUSED)) return 'find -exec, -ok, -delete and -fprint run, delete or write';
  return undefined;
}

/** Why a git command is not a plain read, or undefined. git takes a long option cut short (--outp), so these match its start. */
function gitProblem(args: string[]): string | undefined {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '-C' && args[i + 1]) i += 2;
    else if (args[i] === '--no-pager' || args[i] === '-P') i++;
    else return `git option ${args[i]} is not allowed there`;
  }
  const sub = args[i];
  if (!sub || !GIT_READ_ONLY.has(sub)) return `git ${sub ?? ''} is not a read-only git command`;
  if (args.some((a) => /^--(?:ou|ext|textc|filters)/.test(a))) return 'git --output, --ext-diff, --textconv and --filters write files or run programs';
  if (sub === 'grep' && args.slice(i + 1).some((a) => /^(?:-[a-zA-Z]*O|--op)/.test(a))) return 'git grep -O runs a program';
  return undefined;
}

/** Why a simple command that does not name the daemon's folder may not run beside a read of it, or undefined. */
function besideProblem(seg: string, prog: string): string | undefined {
  if (/\$\(|`|<\(|>\(/.test(seg)) return 'a command substitution beside the daemon\'s files cannot be checked';
  if (SCRIPT_BLOCKS.has(prog) && seg.replace(COMPARE_BLOCK, ' ').replace(/'[^']*'|"[^"]*"/g, ' ').includes('{')) return `a { script } given to ${prog} can run anything (only comparisons of $_ pass)`;
  let bare = seg;
  while (REDIRECT_OUT.test(bare)) bare = bare.replace(REDIRECT_OUT, '');
  if (prog === 'awk') return AWK_COLUMNS.test(bare) ? undefined : 'awk can write files and run commands, so only a filter that prints columns (awk \'{print $1, $3}\') passes';
  if (prog === 'sed') {
    const m = SED_LINES.exec(bare);
    return m && !shellWords(m[1]).some((a) => a.startsWith('-')) ? undefined : 'sed can write files and run commands, so only sed -n \'<from>,<to>p\' passes';
  }
  const words = shellWords(bare);
  if (prog === 'ff-leftovers' && words.length === 2 && words[1] === 'list') return undefined;
  if (prog === 'git') return words[0] === 'git' ? gitProblem(words.slice(1)) : 'git with a prefix or a path of its own cannot be checked';
  if (!BESIDE.has(prog) && !BESIDE_READS.has(prog)) return `${prog || 'that'} cannot run beside a read of the daemon's files (only other reads and filters such as head, tail, grep, sort, wc can)`;
  return flagProblem(prog, words.slice(1));
}

/** Names a path may be kept under: none that a shell or a program gives a meaning (PATH, LESSOPEN, zsh's `path`). */
const VAR_NAME = '(?:[A-Za-z]|(?:LOGS?|FILE|DIR|SRC|DAEMON|DLOG|logs?|file|dir|src|daemon|dlog)\\d?)';
const PLAIN_PATH = String.raw`(?:~(?=/)|\$HOME(?=/)|\$\{HOME\}(?=/))?[\w./:@%+,-]+`;
/** `L=<path>` alone in its statement, bare or quoted (bash), or `$L = '<path>'` (PowerShell). */
const PATH_VAR = new RegExp(String.raw`^\s*(?:(${VAR_NAME})=(?:(${PLAIN_PATH})|"(${PLAIN_PATH})"|'([\w./:@%+,-]+)')|\$(${VAR_NAME})\s*=\s*(?:'([\w.\\/:@%+, -]+)'|"([\w.\\/:@%+, -]+)"))[ \t]*(?:;|&&|\r?\n)`);

/**
 * w11785: `L=<daemon>/logs/daemon.log; grep x $L` as the command the shell runs, so it is judged like the written-out form. Only
 * plain paths set at the very start, one statement each. Undefined when a use of one of them cannot be read for certain.
 */
function withPathVars(cmd: string): string | undefined {
  const known = new Map<string, string>();
  let rest = cmd;
  for (let m = PATH_VAR.exec(rest); m; m = PATH_VAR.exec(rest)) {
    known.set(m[1] ?? m[5], m[2] ?? m[3] ?? m[4] ?? m[6] ?? m[7]);
    rest = rest.slice(m[0].length);
  }
  if (!known.size) return cmd;
  let out = '';
  let q = '';
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (q !== "'" && ch === '$') {
      const v = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*)(?![[:]|[^\x00-\x7f]))/.exec(rest.slice(i));
      const value = v && known.get(v[1] ?? v[2]);
      if (v && typeof value === 'string') {
        // A space in the value splits an unquoted word in bash.
        if (!q && value.includes(' ')) return undefined;
        out += value;
        i += v[0].length - 1;
        continue;
      }
      if ([...known.keys()].some((n) => new RegExp(`^\\$(?:\\{\\W*)?${n}(?!\\w)`).test(rest.slice(i)))) return undefined;
    }
    if (ch === '\\' && rest[i + 1] === '$') return undefined;
    if (q ? ch === q : ch === "'" || ch === '"') q = q ? '' : ch;
    out += ch;
  }
  return out;
}

/** A blank before each unquoted `>` that touches the word before it: `tail a>b` writes b. */
function spacedRedirects(seg: string): string {
  let out = '';
  let q = '';
  for (const ch of seg) {
    if (q ? ch === q : ch === "'" || ch === '"') q = q ? '' : ch;
    else if (!q && ch === '>' && !/(?:^|\s)(?:\d*|&)>?$/.test(out)) out += ' ';
    out += ch;
  }
  return out;
}

/** For a program of the daemon's folder (`<daemon>/trusted/bench/bench_queue.py`): it stays refused. */
const RUN_OWN = 'run the copy of that script in your own clone (for the bench queue, `python scripts/bench/bench_queue.py status` in the game repository)';

/** A copy's target in the worker's own temp folder, by its variable (a written-out path may be anyone's). */
const OWN_TEMP = /^\$(?:TMPDIR|\{TMPDIR\}|[eE][nN][vV]:(?:TEMP|TMP|TMPDIR))(?:[\\/][\w.\\/-]*)?$/;

/** find's actions that run, delete or write. */
const FIND_REFUSED = /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/i;

/**
 * Whether a shell command names the daemon's folder (or a host file beside it), and, when it does, why it is refused (undefined:
 * every simple command naming it is a plain read of what DAEMON_READ_ALLOW and HOST_READ_ALLOW name). `strip` takes those names
 * out of the flattened command, so sandboxGuard's protected-path check still sees every other protected path in it.
 */
export function daemonShell(cmd: string, r: DaemonReads): { named: boolean; why?: string; strip: (flat: string) => string } {
  const c = ctxOf(r);
  const home = normPath(c.home);
  // The secrets folders too, so a shell read of them is judged (and refused) like a Read.
  const names = [normPath(r.dir), ...HOST_READ_ALLOW.map((f) => normPath(join(parentOf(r.dir), f))), ...daemonReadRules(r).deny.slice(1).map(normPath)];
  const spellings = names.flatMap((n) => pathSpellings(n, home));
  const re = spellingsRegex(spellings);
  const count = (s: string) => {
    re.lastIndex = 0;
    return (flatten(s).match(re) ?? []).length;
  };
  const strip = (flat: string) => {
    re.lastIndex = 0;
    return flat.replace(re, ' ');
  };
  const plain = withPathVars(cmd);
  if (!count(cmd) && !count(plain ?? '')) return { named: false, strip };
  const rules = daemonReadRules(r);
  const log = `${r.dir.replace(/\\/g, '/')}/logs/daemon.log`;
  const own = `run \`tail -n 200 "${log}"\` as a command of its own`;
  const copy = `copy the log first (\`tail -n 2000 "${log}" > "$TMPDIR/daemon.log"\`), then work on the copy`;
  // w11785: what to run instead comes first; workers act on a refusal's first words.
  const refuse = (why: string, instead = own) => ({
    named: true,
    strip,
    why:
      `Instead, ${instead}. Refused in the FF Factory daemon's folder ${r.dir}: ${why}. A worker only reads there (w3670): cat, head, tail, less, wc, zcat, grep, rg, ls, find (no -exec or -delete), ` +
      `Get-Content, Select-String, Get-ChildItem, and read-only git in its src folder, of ${DAEMON_READ_ALLOW.join(', ')}, and ${HOST_READ_ALLOW.join(', ')} beside it. ` +
      'Writing, deleting, moving or running anything there stays refused; `cp <log> "$TMPDIR/"` copies one to work on. ' +
      // w11653: the exact form, and where another daemon's log is read.
      `The form that always works: \`tail -n 200 "${log}"\`. For the portal's events, or another install's daemon, use mcp__machine__portal_logs.`,
  });
  // A word as the path it names: home spellings to "~", a flag's inline value (-Path:x, --file=x) to x.
  const asPath = (w: string) => {
    let x = w.replace(/^-{1,2}[A-Za-z][\w-]*[:=](?=.)/, '');
    x = x.replace(/^(?:\$home|\$\{home\}|%userprofile%|\$env:userprofile)(?=[\\/]|$)/i, '~');
    return x;
  };
  const judge = (w: string, kind: 'file' | 'search' | 'names'): string | undefined => {
    let p = asPath(w);
    if (/[*?[\]{}]/.test(p)) {
      p = globBase(p);
      if (kind === 'file') kind = 'search';
    }
    if (kind === 'names' && mayList(p, rules, c)) return undefined;
    if (readProblem(p, kind === 'names' ? 'search' : kind, rules, c)) return `${w} is closed to workers (it can hold a secret or other workers' words)`;
    return undefined;
  };

  if (plain === undefined) return refuse('a variable used that way cannot be read for certain', 'write the file\'s full path out where the variable stands');
  let at = 0;
  let listed = false; // the command before it in the pipe lists names of files that are closed to reading
  for (const seg of splitShell(plain)) {
    const start = plain.indexOf(seg, at);
    const piped = /(?:^|[^|])\|\s*$/.test(plain.slice(at, start));
    at = start + seg.length;
    if (!piped) listed = false;
    const words = shellWords(count(seg) ? spacedRedirects(seg) : seg);
    const prog0 = path.basename((words.find((w) => !/^\w+=/.test(w)) ?? '').replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
    if (!count(seg)) {
      // `ls <daemon> | xargs rm` must not get past because the second command never names where it acts.
      const why = besideProblem(seg, prog0);
      if (why) return refuse(why, prog0 === 'awk' || prog0 === 'sed' ? copy : `run the daemon read as a command of its own (\`tail -n 200 "${log}"\`) and the rest in the next one`);
      if (listed && PIPED_READERS.has(prog0)) return refuse(`${prog0} reads the files a listing pipes to it in PowerShell, closed ones too`);
      continue;
    }
    if (/\$\(|`|<\(|>\(/.test(seg)) return refuse('a command substitution next to the daemon\'s files cannot be checked');
    if (/[({]/.test(seg.replace(/'[^']*'|"[^"]*"/g, ' ').replace(/\\\(|\$\{\w+\}/g, ' '))) return refuse('a bracket next to the daemon\'s files can run a command inside it');
    // Redirects: into the daemon's folder is a write there; out to anywhere else (your $TMPDIR) is fine; `< file` is a read.
    let w: string[] = [];
    for (let i = 0; i < words.length; i++) {
      const out = /^(?:\d*|&)>>?(?:&\d*)?(.*)$/.exec(words[i]);
      if (out) {
        const target = out[1] || words[i + 1] || '';
        if (count(target)) return refuse('a redirect into the daemon\'s folder writes a file there');
        if (!out[1] && !/&\d*$/.test(words[i])) i++;
        continue;
      }
      const inp = /^<(.*)$/.exec(words[i]);
      if (inp) {
        const target = inp[1] || words[i + 1] || '';
        if (count(target)) {
          const why = judge(target, 'file');
          if (why) return refuse(why);
        }
        if (!inp[1]) i++;
        continue;
      }
      w.push(words[i]);
    }
    if (!w.length) continue;
    if (/^\w+=/.test(w[0])) return refuse('an environment prefix, or a variable under that name or in that place, cannot be checked', 'write the file\'s full path out, or set it first under a plain name (`L=<path>; grep x "$L"`)');
    if (w[0] === '&' || w[0] === '.') w = w.slice(1);
    const prog = path.basename(w[0].replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
    const args = w.slice(1);
    const named = args.filter((a) => count(a));
    if (count(w[0])) return refuse(`${w[0]} would run a program from there`, RUN_OWN);

    if (prog === 'git') {
      // git -C <daemon>/src log|show|status|diff...: the code that ran.
      const bad = gitProblem(args);
      if (bad) return refuse(bad, `run \`git -C "${r.dir.replace(/\\/g, '/')}/src" log -5 --oneline\` (log, show, diff, status)`);
      for (const a of named) {
        const why = judge(a, 'search');
        if (why) return refuse(why);
      }
      continue;
    }
    if (prog === 'gzip' || prog === 'gunzip') {
      // Only to the screen: -c / --stdout (with -d), -t, -l.
      if (!args.some((a) => /^(?:-[a-z]*[ctl][a-z]*|--stdout|--to-stdout|--test|--list)$/.test(a))) return refuse(`${prog} without -c, -t or -l writes or removes files`);
      for (const a of named) {
        const why = judge(a, 'file');
        if (why) return refuse(why);
      }
      continue;
    }
    if (prog === 'cp' || prog === 'copy' || prog === 'copy-item') {
      // w11785: named files out to the worker's own temp folder, which is what the `tail ... >` form does.
      const paths = args.filter((a) => !/^-[pvf]+$/.test(a));
      const to = paths.pop() ?? '';
      if (!OWN_TEMP.test(to) || to.includes('..') || !paths.length || !paths.every((a) => count(a) && !a.startsWith('-'))) return refuse(`${prog} there only copies named files into "$TMPDIR/"`, `run \`cp "${log}" "$TMPDIR/"\``);
      for (const a of paths) {
        const why = judge(a, 'file');
        if (why) return refuse(why);
      }
      continue;
    }
    if (prog === 'sed') {
      if (args.some((a) => /^(?:-[a-zA-Z]*i|--in-place)/.test(a))) return refuse('sed -i writes the file', copy);
      if (args.some((a) => a.startsWith('-') && !/^(?:-[nErsuz]*e?|--quiet|--silent|--regexp-extended)$/.test(a))) return refuse('a sed script joined to its flag, or in a file, cannot be checked', copy);
      // Only printing scripts (sed -n '1,40p', '$p', '/x/p'): a `w` or `e` command writes or runs.
      const scripts = args.filter((a) => !a.startsWith('-') && !count(a));
      if (!scripts.every((s) => /^(?:\$|\d+|\/[^/]*\/)?(?:,(?:\$|\d+|\/[^/]*\/))?p$/.test(s))) return refuse('only sed -n \'<from>,<to>p\' reads there', copy);
      for (const a of named) {
        const why = judge(a, 'file');
        if (why) return refuse(why);
      }
      continue;
    }
    if (FILE_READERS.has(prog) || SEARCHERS.has(prog)) {
      const bad = flagProblem(prog, args);
      if (bad) return refuse(bad);
      const recursive = prog === 'rg' || args.some((a) => /^(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--dereference-recursive|-recurse)$/i.test(a));
      for (const a of named) {
        const why = judge(a, recursive ? 'search' : 'file');
        if (why) return refuse(why);
      }
      continue;
    }
    if (LISTERS.has(prog)) {
      const bad = flagProblem(prog, args);
      if (bad) return refuse(bad);
      for (const a of named) {
        const why = judge(a, 'names');
        if (why) return refuse(why);
      }
      listed = named.some((a) => judge(a, 'search') !== undefined);
      continue;
    }
    // A cd into it would let a later relative name (cat daemon.json) past the check: name each file by its full path.
    if (prog === 'cd' || prog === 'pushd' || prog === 'set-location' || prog === 'sl') return refuse('a cd into the daemon\'s folder is refused: name the file you read by its full path');
    return refuse(`${w[0]} is not a read`, prog === 'awk' ? copy : /^(?:python[\d.]*|node|py|uv|bash|sh|zsh|pwsh|powershell|npx|tsx)$/.test(prog) ? RUN_OWN : own);
  }
  return { named: true, strip };
}
