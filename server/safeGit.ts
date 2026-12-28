/**
 * Git that runs no program a checkout's own config names (w5541).
 *
 * A worker writes its checkout's git config freely (`git config` in its worktree writes the clone's shared config, and a
 * `.git` file can point at a git folder the worker made), so any git the machine daemon, the agent host or another Medium
 * process runs there could start a program the worker chose: `core.fsmonitor` runs on `git status`, hooks on a commit or a
 * checkout, a filter's `clean` on `git status` of a changed file, a credential helper on a fetch. Every such git call goes
 * through this module: `run()` (server/proc.ts) and the other generic runners call gitFence/gitFenceSync when the program
 * is git, and a direct child_process call uses the wrappers below. `safeGit.test.ts` fails on a git spawn that does not.
 *
 * What it does, all as command-scope config (GIT_CONFIG_COUNT, which outranks every config file; the caller's own entries
 * and `-c` options come after and still win):
 * - FIXED: keys whose name is known, forced every call, with no race against the worker: no fsmonitor, hooks read from
 *   FF Factory's own folder (server/gitHooks: git-lfs's four hooks and nothing else, so a push still uploads LFS objects;
 *   not `/dev/null`, which would be `\dev\null` on a Windows drive a worker can write), the `cat` pager, `:` editors, no `core.alternateRefsCommand` (w6082), no signing or signature checks (a gpg program never runs), and remote
 *   transports limited to https, http, ssh and file (`ext::` and named remote helpers are refused). Same list as w5514's
 *   standing agents (server/launch.ts STANDING_GIT_CONFIG) except `safe.bareRepository=explicit`: the machines' main
 *   clones are bare and the daemon runs `git -C <bare clone>`, which `explicit` refuses.
 * - SCANNED: keys a repository names freely (`filter.<driver>.clean`, `diff.<driver>.textconv`, `merge.<driver>.driver`,
 *   `remote.<name>.uploadpack`, a credential helper, git-lfs's custom transfer agents). One `git config` call (which runs
 *   no program) reads them in the call's own repository; each one a repository scope sets takes the user's or system's
 *   value back, else a neutral one (git-lfs's standard filter for `filter.lfs.*`, so LFS files still check out). A
 *   repository's credential helpers are dropped and the user's and system's added again in their order. This one has a
 *   race: a worker who writes the key between the scan and the call wins it, so it narrows the gap without closing it.
 *   Calls that start none of those programs and read no object (config, symbolic-ref, worktree list, a plain rev-parse:
 *   needsScan) skip it (w5991). A repository's `protocol.<name>.allow` is scanned too and refused again (w6570).
 * - FIRST-WINS: `remote.<name>.uploadpack`, `remote.<name>.receivepack` and `core.gitProxy` keep the first value git reads,
 *   so no override by value works (w6570). fetch, pull and ls-remote get `--upload-pack=`, push `--receive-pack=`
 *   (firstWinsArgs); the calls that option cannot cover are refused (firstWinsRefusal).
 * - LFS-URL: a repository's git-lfs endpoint (`lfs.url`, `lfs.pushurl`, `remote.<name>.lfsurl`/`lfspushurl`: isLfsUrl) has
 *   no neutral value, so a user's or system's one is put back, and a repository's own one alone is logged on a call that
 *   reaches a remote (w6100, warn-only first: REPO_LFS_URL). The default LFS remote (`remote.lfsdefault`/`lfspushdefault`)
 *   counts too, and so does any endpoint key or `lfs.<url>.access` in the repository's `.lfsconfig` (its worktree file, else
 *   the index's, else HEAD's: lfsConfigSteps), which git-lfs reads with no `git config` row. A call off the network that can
 *   smudge (checkout, reset, merge ...: LFS_VERBS) is logged too, and once enforced it runs with GIT_LFS_SKIP_SMUDGE=1
 *   (lfsSkipSmudge), so its pointers stay pointers and nothing is downloaded from the planted host.
 * - NET-REDIRECT: a repository's proxy, TLS-check, CA and curl-resolve keys (`http.*`, `remote.<name>.proxy`: isNetRedirect)
 *   would send a call and its credentials through a host it names; command scope does not beat an `http.<url>.*` key, so a
 *   call that reaches a remote is refused, and any other gets no lazy fetch and no LFS download (w6998). A repository's
 *   cookie jar (`http.cookieFile`, `http.saveCookies`: isCookieJar) refuses every scanned call: libcurl writes the jar over
 *   the file it names when an https call ends, from the daemon's own process (w6998, the fifth review of PR #1673, N-1).
 * - SUBMODULES: a call that recurses into submodules runs each submodule's own config, which the scan never reads (w6630,
 *   SUBMODULE_GIT_CONFIG); every scanned call runs with SUBMODULE_GIT_CONFIG forced, and the calls it cannot stop are
 *   refused: those that recurse by their own option or setting (submoduleRecursion), and `git add`/`git rm` whose pathspec
 *   covers a submodule (gitlinkCovered).
 * - `diff`, `log`, `show` and `whatchanged` also get `--no-ext-diff --no-textconv`: `diff.external` cannot be overridden
 *   by value (an empty one makes every `git diff` fail, measured by w5514 on git 2.50.1), and the flags need no scan.
 *
 * Measured on git 2.50.1 (safeGit.test.ts): an empty `filter.<d>.clean` or `diff.<d>.textconv` leaves `git status` and
 * `git diff` working with no program run; a `core.hooksPath` naming a regular file runs no hook.
 */
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
  type ExecFileSyncOptions,
  type SpawnOptions,
  type SpawnSyncOptions,
} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { secretEnvNames } from '../shared/secretShapes.ts';
import { runOffThread } from './hostProbe.ts';
import { LOW_START_SCRIPT } from './lowStart.ts';
import { execFileOffThread, type ThreadExecOptions } from './spawnThread.ts';
import type { RunResult } from './proc.ts';
import { projectEnv, projectNow } from './projectRun.ts';
import { fileURLToPath } from 'node:url';

type Env = NodeJS.ProcessEnv;

/** The hooks git finds: git-lfs's own and no other, in the daemon's code, which no worker writes (server/gitHooks). */
export const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gitHooks');

/**
 * w11424: git environment for clean-up and saved-work checks that must ignore `.git/info/grafts` and `refs/replace/*`.
 * `os.devNull` is `/dev/null` on POSIX and `\\.\nul` on Windows (a device path, never `\dev\null` on a writable drive).
 */
export const NO_GIT_REWRITES: Record<string, string> = {
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: os.devNull,
};

/** Forced on every git call; see the header. */
export const FIXED_GIT_CONFIG: [string, string][] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', HOOKS],
  ['core.pager', 'cat'],
  ['core.editor', ':'],
  // Run by a fetch or a receive in a repository whose objects/info/alternates names another (w6082). Empty starts nothing:
  // git tries to run '', reads no alternate refs, and the fetch still works (measured, git 2.56.1, GIT_TRACE).
  ['core.alternateRefsCommand', ''],
  ['sequence.editor', ':'],
  ['log.showSignature', 'false'],
  ['commit.gpgSign', 'false'],
  ['tag.gpgSign', 'false'],
  ['push.gpgSign', 'false'],
  ['merge.verifySignatures', 'false'],
  ['protocol.allow', 'never'],
  ['protocol.https.allow', 'always'],
  ['protocol.http.allow', 'always'],
  ['protocol.ssh.allow', 'always'],
  ['protocol.file.allow', 'always'],
  // w11424: setting GIT_GRAFT_FILE=/dev/null on POSIX prints a deprecation hint on stderr unless silenced.
  ['advice.graftFileDeprecated', 'false'],
];

/** Keys a repository may name a program in, read per call (canonical names: section and key lower case). */
export const SCANNED_KEYS =
  '^(filter\\..+\\.(clean|smudge|process)|merge\\..+\\.driver|diff\\..+\\.(command|textconv)|hook\\..+\\.command|remote\\..+\\.(uploadpack|receivepack|vcs|proxy|lfsurl|lfspushurl)|lfs\\.(url|pushurl)|remote\\.(lfsdefault|lfspushdefault)|http\\.(.+\\.)?(proxy|sslverify|sslcainfo|sslcapath|proxysslcainfo|sslbackend|curloptresolve|cookiefile|savecookies)|submodule\\..+\\.update|lfs\\.customtransfer\\..+\\.path|lfs\\.extension\\..+\\.(clean|smudge)|lfs\\.standalonetransferagent|core\\.(sshcommand|askpass|gitproxy)|gpg\\.(.+\\.)?program|credential\\.(.+\\.)?helper|url\\..+\\.(insteadof|pushinsteadof)|protocol\\..+\\.allow|remotes\\..+|fetch\\.all)$';

/** Scopes no worker writes: the user's and system's config, the caller's own command line (`unknown` is Apple git's Xcode config). */
const TRUSTED_SCOPES = new Set(['system', 'global', 'command', 'unknown']);

const LFS: Record<string, string> = {
  'filter.lfs.clean': 'git-lfs clean -- %f',
  'filter.lfs.smudge': 'git-lfs smudge -- %f',
  'filter.lfs.process': 'git-lfs filter-process',
};

/** The value a repository-set key falls back to when neither the user nor the system sets it. */
function neutral(key: string): string {
  if (LFS[key]) return LFS[key];
  if (/^remote\..+\.uploadpack$/.test(key)) return 'git-upload-pack';
  if (/^remote\..+\.receivepack$/.test(key)) return 'git-receive-pack';
  if (/^submodule\..+\.update$/.test(key)) return 'checkout';
  if (key === 'core.sshcommand') return 'ssh';
  // A repository that allows another transport gets it refused again (w6570: a repository-set protocol.ext.allow=always ran
  // `ext::<command>` through the fence, measured on git 2.56.1; the more specific key beat protocol.allow=never). The four
  // allows in FIXED_GIT_CONFIG are forced there already and skipped here.
  if (/^protocol\..+\.allow$/.test(key)) return 'never';
  return '';
}

/**
 * Keys git keeps the FIRST value of (w6570, measured on git 2.56.1: the command-scope override, read last, loses to the
 * repository's value and the planted program runs): remote.c's handle_config sets `uploadpack` and `receivepack` only while
 * unset, and connect.c's git_proxy_command_options stops at the first `core.gitProxy`. An override by value does nothing for
 * them, so the fence passes the transport's own option instead (firstWinsArgs) and refuses the calls it cannot pass one to
 * (firstWinsRefusal). core.gitProxy runs only on a git:// URL, which the protocol allows refuse unless the user's or the
 * system's config allows git://.
 */
const isFirstWins = (key: string) => /^remote\..+\.(uploadpack|receivepack)$/.test(key) || key === 'core.gitproxy';
const FIXED_KEYS = new Set(FIXED_GIT_CONFIG.map(([k]) => k.toLowerCase()));
/** Subcommands that take the upload or receive program as an option, and the key each one replaces. */
const PACK_OPTION: Record<string, { key: string; flag: string }> = {
  fetch: { key: 'uploadpack', flag: '--upload-pack' },
  pull: { key: 'uploadpack', flag: '--upload-pack' },
  'ls-remote': { key: 'uploadpack', flag: '--upload-pack' },
  push: { key: 'receivepack', flag: '--receive-pack' },
};

/**
 * `args` with `--upload-pack=` or `--receive-pack=` right after the subcommand when the repository's own config sets that
 * key (w6570): the user's or the system's value of the same key, else git's default. The caller's own option, later on the
 * line, still wins.
 */
export function firstWinsArgs(args: string[], rows: { scope: string; key: string; value: string }[]): string[] {
  const { sub } = splitGlobal(args);
  const o = PACK_OPTION[args[sub] ?? ''];
  if (!o) return args;
  const planted = rows.find((r) => !TRUSTED_SCOPES.has(r.scope) && r.key.startsWith('remote.') && r.key.endsWith(`.${o.key}`));
  if (!planted) return args;
  const back = rows.filter((r) => TRUSTED_SCOPES.has(r.scope) && r.scope !== 'command' && r.key === planted.key).at(-1);
  return [...args.slice(0, sub + 1), `${o.flag}=${back ? back.value : neutral(planted.key)}`, ...args.slice(sub + 1)];
}

/**
 * Keys scanned only to read, never overridden (w6570 review): a remote group (`remotes.<group>`) and `fetch.all` make a fetch
 * or pull start one child `git fetch` per remote, and the injected `--upload-pack=` never reaches those children.
 */
const isReadOnly = (key: string) => /^remotes\..+$/.test(key) || key === 'fetch.all';

/**
 * w6630: a call that recurses into submodules starts a child git in each one, and the child reads that submodule's own config
 * (`.git/modules/<name>/config`, or wherever the submodule's `.git` file points), which the scan never reads. The fixed keys
 * reach the child (command scope passes to it: a submodule's core.fsmonitor and post-checkout hook did not run), but nothing
 * else does: a submodule's planted remote.origin.uploadpack, core.sshCommand and filter clean/smudge all ran through the
 * fence on a plain `git fetch origin` (fetch.recurseSubmodules=on-demand is git's default), `pull --recurse-submodules`,
 * `submodule update --remote`, `diff --submodule=diff` and `status` (measured, git 2.56.1.windows.1). Scanning submodule
 * configs was not taken: a submodule's `.git` file can point at any folder, and a linked worktree keeps its own `modules/`.
 *
 * SUBMODULE_GIT_CONFIG is forced on every scanned call (not only in repositories that look like they have submodules: a
 * populated submodule whose keys were removed from the superproject's config still recursed, w6648). It
 * stopped a default fetch and pull, `status`, a working-tree diff, `stash`, `commit -a`, and (with diff.submodule=short) a
 * diff between commits, which otherwise runs the submodule's diff.external, smudge filter and, in a partial clone, a lazy
 * fetch through its core.sshCommand (measured by w6648 and here). It does not stop these, which start a child git in the
 * submodule whatever the config says (measured): an explicit `--recurse-submodules`, `--ignore-submodules=none|untracked` or
 * `--submodule=diff|log`, `git submodule` and `submodule--helper`, a caller's own `-c` of those keys, `git rm` of a
 * submodule (`--cached` too), and `git add -A`, `add .` or `add -u` whose pathspec covers one (`add -A -- . ':!sub'` ran
 * nothing). Those are refused (submoduleRecursion; gitlinkCovered for add, rm and mv). A submodule's own `ignore` setting
 * beats the forced diff.ignoreSubmodules (w6691), so the fence also passes options (IGNORE_SUBMODULES_OPT, QUIET_OPT) and
 * refuses what no option stops in a repository with a submodule (wholeIndexCall). No Final-Factory repository has
 * submodules; the warn-only step (ff-factory #1538) shipped first, by lothsahn's lockout rule. Forcing it changes what `git
 * status` reports in a repository that has them (a submodule's uncommitted edits stop showing), so the clean-up checks each
 * submodule as its own repository (cleanup.ts submoduleWorkWhy).
 */
export const SUBMODULE_GIT_CONFIG: [string, string][] = [
  ['submodule.recurse', 'false'],
  ['fetch.recurseSubmodules', 'false'],
  // status and diff look inside each submodule's working tree with a child `git status`; `dirty` still reads its HEAD.
  ['diff.ignoreSubmodules', 'dirty'],
  ['status.submoduleSummary', 'false'],
  // `diff` or `log` reads the submodule's own objects and runs its diff programs between the two commits a gitlink moved.
  ['diff.submodule', 'short'],
  // An autostash is a `stash push` (w6691: `rebase --autostash` and `merge --autostash` ran a submodule's clean filter).
  ['rebase.autoStash', 'false'],
  ['merge.autoStash', 'false'],
];

/**
 * A submodule's own `submodule.<name>.ignore` (in .gitmodules, which a branch brings, or the repository's config) beats
 * diff.ignoreSubmodules (w6691's review of #1544: with `ignore = none` in .gitmodules, `status`, `diff`, `diff-files`,
 * `diff-index`, `checkout <branch>`, `stash`, `commit` and `describe --dirty` ran the submodule's clean filter through the
 * forced config, measured on git 2.56.1.windows.1). Only an `--ignore-submodules` option beats it, and only these take one, so
 * the fence passes `--ignore-submodules=dirty` right after them (a caller's own `all` or `dirty`, later, still wins;
 * `none` and `untracked` are refused).
 */
const IGNORE_SUBMODULES_OPT = new Set(['status', 'diff', 'diff-files', 'diff-index']);
/**
 * Calls whose only look into a submodule is the summary of local changes they print, which `--quiet` turns off (measured: a
 * `checkout <branch>` or `switch` ran the filter, `checkout -q`, `switch -q`, `stash apply -q` and `stash pop -q` none, as did
 * `checkout --no-quiet <branch> --quiet`). The fence passes `--quiet` last before any `--`, so it beats a caller's `--no-quiet`.
 */
const QUIET_OPT = new Set(['checkout', 'switch', 'stash apply', 'stash pop']);

/**
 * Calls that look into every submodule whatever any option says (measured with `ignore = none`, git 2.56.1.windows.1):
 * `commit` (with nothing staged, and `--dry-run`), `stash` (push, save, bare, create, and `stash branch`, which takes no
 * `--quiet`), `describe --dirty` and `--broken`, and an autostash (`rebase`, `merge` or `pull` with `--autostash`, or a
 * caller's `-c rebase.autoStash` or `merge.autoStash`). Also a real merge (`merge` or `pull` other than `--ff-only`; w6713:
 * `merge --no-ff`, `--squash`, `--no-edit` and `pull --no-rebase` ran the filter) and `difftool` and `mergetool`, whose child
 * git gets no option of the fence's: a `-c submodule.<name>.ignore` would need each name, and a merged .gitmodules can bring
 * a new one. The fence lists the whole index and refuses them in a repository with a submodule (gitlinkCovered).
 */
export function wholeIndexCall(args: string[]): boolean {
  const { sub } = splitGlobal(args);
  const name = args[sub] ?? '';
  const rest = args.slice(sub + 1);
  const opts = rest.slice(0, rest.includes('--') ? rest.indexOf('--') : rest.length).map((a) => a.split('=')[0]!);
  if (name === 'commit') return true;
  if (name === 'stash') return !rest[0] || rest[0].startsWith('-') || /^(push|save|create|branch)$/.test(rest[0]);
  if (name === 'describe') return opts.some((o) => (o.startsWith('--di') && isOpt(o, '--dirty')) || (o.startsWith('--b') && isOpt(o, '--broken')));
  if (name === 'difftool' || name === 'mergetool') return true;
  if (!/^(rebase|merge|pull)$/.test(name)) return false;
  if (opts.some((o) => o.startsWith('--au') && isOpt(o, '--autostash'))) return true;
  // Only the shapes FF Factory runs pass (w6731: a later `--no-ff` or `--ff` beats `--ff-only`, and `-m --ff-only` is a
  // message): `merge --abort`, `merge --quit` (each resets to a commit), and `merge` or `pull` with `--ff-only`, `-q` and
  // refs, none of which takes a value.
  if (name !== 'rebase' && !(name === 'merge' && rest.length === 1 && /^--(abort|quit)$/.test(rest[0]!)) && !(rest.includes('--ff-only') && rest.every((a) => a === '--ff-only' || a === '-q' || a === '--quiet' || !a.startsWith('-')))) return true;
  for (let i = 0; i < sub; i++) {
    const a = args[i]!;
    const pair = a === '-c' || a === '--config-env' ? args[i + 1] ?? '' : a.startsWith('--config-env=') ? a.slice(13) : a.startsWith('-c') ? a.slice(2) : '';
    const eq = pair.indexOf('=');
    const key = (eq < 0 ? pair : pair.slice(0, eq)).toLowerCase();
    if (/^(rebase|merge)\.autostash$/.test(key) && (a.startsWith('--config-env') || gitTrue(eq < 0 ? '' : pair.slice(eq + 1)))) return true;
  }
  return false;
}

/** Config keys that make git recurse into submodules, and the values that do (a caller's `-c` beats the forced value). */
const SUBMODULE_KEYS: [RegExp, RegExp][] = [
  [/^(submodule\.recurse|fetch\.recursesubmodules|submodule\..+\.fetchrecursesubmodules|status\.submodulesummary)$/, /^(?!(no|false|off|0)$)/],
  [/^(diff\.ignoresubmodules|submodule\..+\.ignore)$/, /^(none|untracked)$/],
  [/^diff\.submodule$/, /^(?!short$)/],
];
/** Subcommands whose `--submodule...` option is not diff's (`fetch --submodule-prefix`). */
const OTHER_SUBMODULE_OPT = new Set(['fetch', 'pull', 'clone']);

/** The option, setting or subcommand by which a call recurses into submodules whatever the config says, or undefined (w6630). */
export function submoduleRecursion(args: string[]): string | undefined {
  const { sub } = splitGlobal(args);
  const name = args[sub] ?? '';
  // A clone's submodules are new repositories whose config git writes itself.
  if (name === 'clone') return undefined;
  for (let i = 0; i < Math.min(sub, args.length); i++) {
    const a = args[i] ?? '';
    const pair = a === '-c' || a === '--config-env' ? args[i + 1] ?? '' : a.startsWith('--config-env=') ? a.slice(13) : a.startsWith('-c') ? a.slice(2) : '';
    const eq = pair.indexOf('=');
    const key = (eq < 0 ? pair : pair.slice(0, eq)).toLowerCase();
    // --config-env names an environment variable, not the value: any of the keys counts.
    const value = a.startsWith('--config-env') ? '' : eq < 0 ? 'true' : pair.slice(eq + 1).toLowerCase();
    if (SUBMODULE_KEYS.some(([k, v]) => k.test(key) && (a.startsWith('--config-env') || v.test(value)))) return `\`${a === '-c' || a === '--config-env' ? `${a} ${pair}` : a}\``;
  }
  if (name === 'submodule' || name === 'submodule--helper') return `\`git ${name}\``;
  for (const a of args.slice(sub + 1)) {
    if (a === '--') break;
    const eq = a.indexOf('=');
    const opt = eq < 0 ? a : a.slice(0, eq);
    const value = eq < 0 ? '' : a.slice(eq + 1).toLowerCase();
    if (opt.startsWith('--rec') && isOpt(opt, '--recurse-submodules') && !/^(no|false|off|0)$/.test(value)) return `\`${a}\``;
    if (opt.startsWith('--ig') && isOpt(opt, '--ignore-submodules') && /^(none|untracked)$/.test(value)) return `\`${a}\``;
    // `--submodule` alone is `--submodule=log`.
    if (!OTHER_SUBMODULE_OPT.has(name) && opt.startsWith('--sub') && isOpt(opt, '--submodule') && value !== 'short') return `\`${a}\``;
  }
  return undefined;
}

/** The w6630 refusal of a call that recurses into submodules by its own option or setting, or undefined. */
export function submoduleRefusal(args: string[]): string | undefined {
  const how = submoduleRecursion(args);
  if (!how) return undefined;
  const name = args[splitGlobal(args).sub] ?? '';
  return `refused by FF Factory (w6630): \`git ${name}\` recurses into submodules (${how}), where git reads each submodule's own config, which the fence does not scan; run git in the submodule itself (\`git -C <submodule> ...\`), where the fence scans its config`;
}

/** git's own commands, which no alias shadows (git runs a builtin before it looks for an alias). */
const BUILTINS = new Set(['add', 'am', 'apply', 'archive', 'branch', 'cat-file', 'check-ignore', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'config', 'count-objects', 'describe', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'difftool', 'fetch', 'for-each-ref', 'fsck', 'gc', 'grep', 'hash-object', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'maintenance', 'merge', 'merge-base', 'mergetool', 'mv', 'notes', 'prune', 'pull', 'push', 'read-tree', 'rebase', 'reflog', 'remote', 'repack', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'show', 'show-ref', 'sparse-checkout', 'stash', 'status', 'submodule', 'switch', 'symbolic-ref', 'tag', 'update-index', 'update-ref', 'var', 'version', 'worktree', 'write-tree']);

/**
 * The w6731 refusal of an alias, or undefined. git runs a name that is neither one of its commands nor a `git-<name>` program
 * as `alias.<name>` (the repository's config, the user's, or a caller's `-c`), and the fence's options and refusals apply to
 * the name it is given: `-c alias.st=status st`, and `st` with `alias.st=status` in the repository's config, ran a
 * submodule's clean filter (measured by w6731's review on git 2.56.1). The scan reads every `alias.*` (SCAN_KEYS); a call
 * whose name an alias defines is refused, unless it names one of git's own commands (BUILTINS), which an alias never shadows.
 */
export function aliasRefusal(args: string[], rows: { key: string }[]): string | undefined {
  const { sub } = splitGlobal(args);
  const name = args[sub];
  if (!name || name.startsWith('-') || BUILTINS.has(name)) return undefined;
  const key = `alias.${name.toLowerCase()}`;
  const caller = args.slice(0, sub).some((a, i) => {
    const pair = a === '-c' || a === '--config-env' ? args[i + 1] ?? '' : a.startsWith('--config-env=') ? a.slice(13) : a.startsWith('-c') ? a.slice(2) : '';
    return pair.split('=')[0]!.toLowerCase() === key;
  });
  if (!caller && !rows.some((r) => r.key === key)) return undefined;
  return `refused by FF Factory (w6731): \`git ${name}\` runs the alias ${key}, which the fence does not resolve (its options and refusals apply to the name it is given); name the git command itself`;
}

/** Calls the fence lists the index entries of their pathspec for (gitlinkListArgs). */
const PATHSPEC_CALLS = new Set(['add', 'rm', 'mv']);

/** The global options that change how a pathspec matches; the listing takes the same ones as the call. */
const PATHSPEC_GLOBALS = new Set(['--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs']);

/** Whether git reads a pathspec literally: `--literal-pathspecs` or GIT_LITERAL_PATHSPECS (git's boolean; empty is false). */
function literalPathspecs(args: string[], env: Env): boolean {
  const v = env.GIT_LITERAL_PATHSPECS;
  return args.slice(0, splitGlobal(args).sub).includes('--literal-pathspecs') || (v !== undefined && v.trim() !== '' && gitTrue(v));
}

/**
 * The listing's environment: the scan's, with literal pathspecs off, so `:/` and `:(literal)` keep their meaning, and no lazy
 * fetch (w7291): in a partial clone with a sparse index the listing expands the index and reads the trees outside the cone,
 * fetching a missing one from the promisor remote; the listing gets none of the call's overrides, so it fetches nothing
 * (server/safeGitLazyList.test.ts). The listing then fails as a failed fetch made it fail before (git 2.56.1 on Windows and Linux
 * crashes, and gitlinkCovered refuses the call). A `--filter=blob:none` clone keeps its trees, so its listing reads no missing
 * object.
 */
export const gitlinkListEnv = (env: Env): Env => ({ ...scanEnv(env), GIT_LITERAL_PATHSPECS: '0', GIT_NO_LAZY_FETCH: '1' });

/**
 * The `git ls-files` arguments that list the index entries a call covers, or undefined for a call that needs no listing
 * (w6630), run with gitlinkListEnv:
 * - add, rm and mv start a child `git status` in each submodule their pathspec covers, whatever the config says (measured),
 *   so the listing takes the same pathspec and pathspec options. With no pathspec, or one read from a file (any prefix of
 *   `--pathspec-from-file` git takes, w6691: `--pathspec-fr` got past an exact match), it lists the whole index (`:/`). A
 *   literal call's pathspec is passed as `:(literal)<spec>` (the environment turns literal off for `:/`).
 * - a wholeIndexCall lists the whole index.
 */
export function gitlinkListArgs(args: string[], env: Env = {}): string[] | undefined {
  const { location, sub } = splitGlobal(args);
  const name = args[sub] ?? '';
  const whole = [...location, 'ls-files', '-s', '-z', '--', ':/'];
  if (wholeIndexCall(args)) return whole;
  if (!PATHSPEC_CALLS.has(name)) return undefined;
  const specs: string[] = [];
  const rest = args.slice(sub + 1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--') {
      specs.push(...rest.slice(i + 1));
      break;
    }
    if (a.startsWith('-')) {
      const opt = a.split('=')[0]!;
      if (opt.startsWith('--pa') && isOpt(opt, '--pathspec-from-file')) return whole;
      if (opt === a && opt.startsWith('--ch') && isOpt(opt, '--chmod')) i++;
      continue;
    }
    specs.push(a);
  }
  if (!specs.length) return whole;
  const flags = args.slice(0, sub).filter((a) => PATHSPEC_GLOBALS.has(a));
  return [...location, ...flags, 'ls-files', '-s', '-z', '--', ...(literalPathspecs(args, env) ? specs.map((s) => `:(literal)${s}`) : specs)];
}

/** The gitlink listing's output limit: it lists every index entry the pathspec covers (a game checkout's whole index is MBs). */
export const LIST_MAX_BUFFER = 256 * 1024 * 1024;

/** The first submodule (an index entry of mode 160000) in `git ls-files -s -z` output, or undefined. */
export function gitlinkIn(out: string): string | undefined {
  for (const e of out.split('\0')) if (e.startsWith('160000 ')) return e.slice(e.indexOf('\t') + 1);
  return undefined;
}

/**
 * The w6630 refusal of an add or rm call from its gitlink listing, or undefined. A listing that failed refuses, except exit
 * 128 with nothing listed (not a repository, or a pathspec outside it: the call fails the same way by itself).
 */
export function gitlinkCovered(args: string[], exit: number | null, out: string): string | undefined {
  const name = args[splitGlobal(args).sub] ?? '';
  if (exit === 128 && out === '') return undefined;
  if (exit !== 0) return `refused by FF Factory (w6630): the fence could not list the submodules \`git ${name}\` covers (${exit === null ? 'no exit' : `exit ${exit}`}); \`git ${name}\` starts a child git in each one, which reads its own config, unscanned`;
  const link = gitlinkIn(out);
  if (!link) return undefined;
  if (!PATHSPEC_CALLS.has(name))
    return `refused by FF Factory (w6630): \`git ${name}\` runs in a repository with the submodule ${link} and looks into it whatever the config says (a submodule's own \`ignore\` setting beats the fence's), starting a child git there that reads that submodule's own config, unscanned; run it in the submodule itself (\`git -C ${link} ...\`) or in a clone with no submodules`;
  return `refused by FF Factory (w6630): \`git ${name}\` covers the submodule ${link}, and starts a child git in it whatever the config says, which reads that submodule's own config, unscanned; leave the submodules out of the pathspec (\`':!${link}'\`) or run git in the submodule itself (\`git -C ${link} ...\`)`;
}

/** fetch and pull options that take their value as the next argument (so it is not read as the remote). */
const FETCH_VALUE_OPTS = new Set(['-j', '--jobs', '--depth', '--deepen', '--shallow-since', '--shallow-exclude', '-o', '--server-option', '--upload-pack', '--refmap', '--negotiation-tip', '--filter', '--recurse-submodules-default', '--submodule-prefix', '-s', '--strategy', '-X', '--strategy-option', '--cleanup']);

/**
 * Whether a fetch argument is a cluster of short options holding `-m` (`--multiple`, w6633: `fetch -m origin b` and
 * `fetch -qm origin b` ran a planted uploadpack, measured by w6629). The letters after one that takes a value (`-j`, `-o`)
 * are that value. pull has no `-m` (`git pull -h`).
 */
function shortMultiple(a: string): boolean {
  if (!/^-[^-]/.test(a)) return false;
  for (const c of a.slice(1)) {
    if (c === 'm') return true;
    if (c === 'j' || c === 'o') return false;
  }
  return false;
}

/**
 * Whether `remote <rest>` is `remote add` with its fetch (w6650): `-f`, any prefix of `--fetch` from `--f`, or `f` in a cluster
 * of short options (`-ftmaster`). In a cluster, the letters after `-t` or `-m` are that option's value (`-tf` tracks a branch
 * named f). git's options may come after the name and URL, so every argument before `--` counts.
 */
function remoteAddFetches(rest: string[]): boolean {
  if (rest[0] !== 'add') return false;
  for (const a of rest.slice(1)) {
    if (a === '--') return false;
    if (a.startsWith('--')) {
      if (isOpt(a, '--fetch')) return true;
    } else if (/^-./.test(a)) {
      for (const c of a.slice(1)) {
        if (c === 'f') return true;
        if (c === 't' || c === 'm') break;
      }
    }
  }
  return false;
}

/**
 * The arguments from a subcommand's own verb on (`remote -v add -f c u` gives `add -f c u`): `remote` takes `-v`/`--verbose`
 * ahead of its verb (w6652's review of PR #1534: `remote -v add -f`, `remote -v update` and `remote -v show` went past both
 * checks). Every leading argument that starts with `-` is skipped, `--` included; `remote -v` alone gives none.
 */
const fromVerb = (rest: string[]) => {
  const i = rest.findIndex((a) => !a.startsWith('-'));
  return i < 0 ? [] : rest.slice(i);
};

/** The remote (or group) a fetch or pull names, or undefined when it names none. */
function remoteArg(rest: string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') return rest[i + 1];
    if (!a.startsWith('-')) return a;
    if (FETCH_VALUE_OPTS.has(a)) i++;
  }
  return undefined;
}

/** git's boolean: true, yes, on, a non-zero number, or a key with no value. */
const gitTrue = (v: string) => /^(true|yes|on|)$/i.test(v.trim()) || (/^-?\d+$/.test(v.trim()) && Number(v) !== 0);
/**
 * An argument git may read as `--<long>`: git takes any unique prefix, down to one letter after the dashes (`fetch --m` is
 * `--multiple`, w6638's review of PR #1534). An ambiguous prefix (`fetch --a`) is refused too; git fails it anyway.
 */
const isOpt = (a: string, long: string) => a.length >= 3 && long.startsWith(a);

/**
 * Whether a call starts an upload or receive program, and whether the injected option reaches every one (w6570):
 * - `covered`: ls-remote, push's own transport (receivepack), and a fetch or pull of ONE remote. A fetch or pull of several
 *   (`--all`, `--multiple`, a remote group, `fetch.all` with no remote named) starts a child `git fetch` per remote, which never
 *   gets the option (measured by the review of PR #1523 on git 2.56.1): uncovered.
 * - `uncovered`: also `push` (git-lfs's pre-push hook runs `git ls-remote origin` as a child, measured), `remote show`,
 *   `remote prune`, `remote update`, `remote set-head --auto`, `remote add --fetch`, `submodule`, and git-lfs's fetch, pull, push,
 *   pre-push and prune.
 * - `none`: everything else, `remote -v`, `lfs env`, `clone` (a new repository, none of this one's config) and `archive --remote`
 *   (it runs the remote's upload-archive, not uploadpack) among them (the review measured these run nothing).
 */
export function uploadReach(args: string[], rows: { key: string; value: string }[]): 'covered' | 'uncovered' | 'none' {
  const { sub } = splitGlobal(args);
  const name = args[sub] ?? '';
  const rest = args.slice(sub + 1);
  if (name === 'ls-remote') return 'covered';
  if (name === 'fetch' || name === 'pull') {
    if (rest.some((a) => isOpt(a, '--all') || isOpt(a, '--multiple') || (name === 'fetch' && shortMultiple(a)))) return 'uncovered';
    const remote = remoteArg(rest);
    if (remote === undefined) {
      const all = rows.filter((r) => r.key === 'fetch.all').at(-1);
      return all && gitTrue(all.value) && !rest.includes('--no-all') ? 'uncovered' : 'covered';
    }
    return rows.some((r) => r.key === `remotes.${remote.toLowerCase()}`) ? 'uncovered' : 'covered';
  }
  if (name === 'push' || name === 'submodule') return 'uncovered';
  const own = fromVerb(rest);
  const verb = own[0] ?? '';
  if (name === 'remote') {
    if (/^(show|prune|update)$/.test(verb)) return 'uncovered';
    if (verb === 'set-head' && own.some((a) => a === '-a' || isOpt(a, '--auto'))) return 'uncovered';
    if (remoteAddFetches(own)) return 'uncovered';
  }
  if (name === 'lfs' && /^(fetch|pull|push|pre-push|prune)$/.test(verb)) return 'uncovered';
  return 'none';
}

/**
 * How to remove a repository-set key, for a refusal's message: `git config --local` does not touch a key in the worktree's
 * own config (extensions.worktreeConfig; review of PR #1523: `--local --unset-all` exits 5 there), so the scope found picks
 * the option. A key from an included file names that file's scope too, and is removed in the file itself.
 */
export function unsetHint(row: { scope: string; key: string }): string {
  const where = row.scope === 'worktree' ? '--worktree' : '--local';
  return `remove it with \`git config ${where} --unset-all ${row.key}\` in that repository`;
}

/**
 * Why a call is refused for a first-wins key, or undefined (w6570; the warn step was PR #1523): in a repository whose own
 * config sets uploadpack, an `uncovered` call (uploadReach) starts the planted program where no option reaches it, and with
 * core.gitProxy set every call that reaches a remote may start it (no option replaces it). A repository-set receivepack needs
 * nothing: only push's own transport starts it, and `--receive-pack` covers that.
 */
export function firstWinsRefusal(args: string[], rows: { scope: string; key: string; value: string }[]): string | undefined {
  const name = args[splitGlobal(args).sub] ?? '';
  const planted = rows.filter((r) => !TRUSTED_SCOPES.has(r.scope));
  const reach = uploadReach(args, rows);
  const up = planted.find((r) => /^remote\..+\.uploadpack$/.test(r.key));
  const proxy = planted.find((r) => r.key === 'core.gitproxy');
  const bad = (reach === 'uncovered' && up) || (reach !== 'none' && proxy);
  if (!bad) return undefined;
  return `refused by FF Factory (w6570): the repository's own config sets ${bad.key}, which git runs ahead of the fence's override (it keeps the first value) on \`git ${name}\`; ${unsetHint(bad)}`;
}

/** Whether a call runs with lazy fetch off (w6570): the repository sets uploadpack, which a partial clone's lazy fetch starts. */
export function lazyFetchOff(rows: { scope: string; key: string }[]): boolean {
  return rows.some((r) => !TRUSTED_SCOPES.has(r.scope) && /^remote\..+\.uploadpack$/.test(r.key));
}

const isCredential = (key: string) => /^credential\.(.+\.)?helper$/.test(key);
const isUrlRewrite = (key: string) => /^url\..+\.(insteadof|pushinsteadof)$/.test(key);
/**
 * Keys that send an https call through a host the repository names, or stop git checking who answers (w6998, the fourth
 * review of PR #1673, H-A: `http.proxy` with `http.sslVerify=false` in a checkout's own config gave a listener of the worker's
 * the token on a push and an ls-remote). Command scope does not beat an `http.<url>.*` key, so a call that reaches a remote
 * with one set is refused (refusal), and any other call gets no lazy fetch and no LFS download (fenced).
 */
export const isNetRedirect = (key: string) =>
  /^http\.(.+\.)?(proxy|sslverify|sslcainfo|sslcapath|proxysslcainfo|sslbackend|curloptresolve)$/.test(key) || /^remote\..+\.proxy$/.test(key);

/** Subcommands that reach a remote, where a repository's `url.<base>.insteadOf` could send the call (and a token) elsewhere. */
/**
 * A repository's cookie jar (w6998, the fifth review of PR #1673, N-1): with `http.saveCookies` libcurl writes the jar over the
 * file `http.cookieFile` names when an https call ends, so a checkout's config made the daemon's fenced ls-remote replace a
 * file of the worker's choosing (measured on BEAST). Any https call can write it (a lazy fetch, an LFS download, a child fetch
 * of a subcommand outside NETWORK), so every scanned call with either key set is refused (refusal).
 */
export const isCookieJar = (key: string) => /^http\.(.+\.)?(cookiefile|savecookies)$/.test(key);

/**
 * Subcommands that reach a remote, where a repository's `url.<base>.insteadOf` could send the call (and a token) elsewhere.
 * `maintenance` (its prefetch task) and `request-pull` run a child fetch or ls-remote that reads the repository's config
 * (w6998, the fifth review of PR #1673, N-2: each went through a planted http.proxy).
 */
const NETWORK = new Set(['fetch', 'pull', 'push', 'clone', 'ls-remote', 'remote', 'submodule', 'lfs', 'archive', 'maintenance', 'request-pull']);

/**
 * A repository's git-lfs endpoint (w6100): it would send an LFS transfer, and the credentials git-lfs asks git for, to a host
 * the repository names. It has no neutral value: an empty `lfs.url` leaves git-lfs with no endpoint (measured, git 2.56.1 and
 * git-lfs on Windows). A user's or system's value is put back; a repository's own one alone is logged on a call that reaches
 * a remote, and refused once REPO_LFS_URL is 'enforce'. (Its proxy and TLS keys are w6998's isNetRedirect, refused already.)
 */
export const isLfsUrl = (key: string) => /^(remote\..+\.(lfsurl|lfspushurl)|lfs\.(url|pushurl)|remote\.(lfsdefault|lfspushdefault))$/.test(key);

/**
 * 'warn': log a call with a repository-set git-lfs endpoint (repoLfs) and make it; 'enforce': refuse it (w6100, lockout rule).
 * Enforced by w7311: since the warn-only deploy, every warn in BEAST's daemon logs came from probe repositories a review
 * planted on purpose, none from a legitimate checkout, and the portal's journal had none.
 */
export const REPO_LFS_URL: 'warn' | 'enforce' = 'enforce';

/**
 * The scan rows' scope for keys read from a checkout's `.lfsconfig` (w7262's review, finding 2): git-lfs reads that file from
 * the worktree, else from the index, else from HEAD, and `git config --show-scope` never lists it. Never a trusted scope.
 */
export const LFSCONFIG_SCOPE = 'lfsconfig';

/**
 * What the fence reads from `.lfsconfig`: the endpoint keys (isLfsUrl) and `lfs.<url>.access`. The access mode is counted
 * only there: git-lfs itself writes `lfs.<url>.access` into `.git/config` when a server asks for credentials, and never
 * writes `.lfsconfig`; none of the game repository, ffu and ff-factory commits one (GitHub contents API, 2026-11-30).
 */
const LFSCONFIG_KEYS = '^(remote\\..+\\.(lfsurl|lfspushurl)|lfs\\.(url|pushurl)|remote\\.(lfsdefault|lfspushdefault)|lfs\\..+\\.access)$';

/**
 * Subcommands that can start git-lfs (w7262's review, finding 1): the network ones, and those that write files into the
 * worktree, whose smudge filter downloads LFS objects from the endpoint (measured by w7262: a fenced `git checkout -- f.bin`
 * posted twice to a repository-set lfs.url). Only these read `.lfsconfig` and log the w6100 warning.
 */
const LFS_VERBS = new Set([...NETWORK, 'checkout', 'switch', 'reset', 'restore', 'merge', 'rebase', 'cherry-pick', 'revert', 'stash', 'worktree', 'read-tree', 'checkout-index', 'am', 'sparse-checkout', 'bisect', 'apply', 'difftool', 'mergetool']);

/**
 * The subcommands of those verbs that only list and write no file (w7311): `stash list` and `stash show` (the clean-up's
 * unpushed-work check runs `stash list` in every clone it looks at), `worktree list`, `sparse-checkout list`.
 */
const LFS_READ_ONLY: Record<string, Set<string>> = {
  stash: new Set(['list', 'show']),
  worktree: new Set(['list']),
  'sparse-checkout': new Set(['list']),
};

/** Whether a call can start git-lfs's smudge: an LFS_VERBS verb, or `cat-file --filters` (w7268's review). */
function mayRunLfs(args: string[]): boolean {
  const { sub } = splitGlobal(args);
  const verb = args[sub] ?? '';
  if (verb === 'cat-file') return args.slice(sub + 1).some((a) => a === '--filters' || a.startsWith('--filters='));
  return LFS_VERBS.has(verb) && !LFS_READ_ONLY[verb]?.has(args[sub + 1] ?? '');
}

/**
 * A key name as the w6100 messages print it (w7311): the URL in a subsection such as `lfs.<url>.access` is left out, since it
 * can carry a user name or a token. A remote's name (`remote.origin.lfsurl`) is kept.
 */
export function shownKey(key: string): string {
  const a = key.indexOf('.');
  const b = key.lastIndexOf('.');
  if (a < 0 || b <= a) return key;
  return /[:/@]/.test(key.slice(a + 1, b)) ? `${key.slice(0, a)}.<url>${key.slice(b)}` : key;
}

/** The first repository-set git-lfs endpoint no user or system value covers (from `.git/config` or `.lfsconfig`), or undefined. */
export function repoLfs(rows: { scope: string; key: string }[]): { scope: string; key: string } | undefined {
  const covered = (key: string) => rows.some((t) => t.key === key && TRUSTED_SCOPES.has(t.scope) && t.scope !== 'command');
  return rows.find((x) => (x.scope === LFSCONFIG_SCOPE || (!TRUSTED_SCOPES.has(x.scope) && isLfsUrl(x.key))) && !covered(x.key));
}

function lfsWhy(r: { scope: string; key: string }): string {
  const key = shownKey(r.key);
  return r.scope === LFSCONFIG_SCOPE
    ? `the repository's .lfsconfig sets ${key}, which could send this call's LFS transfer, and its credentials, to a host it names; remove it from .lfsconfig (and \`git rm --cached .lfsconfig\` if it is committed) in that repository`
    : `the repository's own config sets ${key}, which could send this call's LFS transfer, and its credentials, to a host it names; remove it with \`git config --local --unset-all ${key}\` in that repository`;
}

/** The w6100 check for a network call: a repository-set git-lfs endpoint is logged ('warn') or refuses the call ('enforce'). */
function lfsUrlRefusal(args: string[], rows: { scope: string; key: string }[]): string | undefined {
  const verb = args[splitGlobal(args).sub] ?? '';
  if (!NETWORK.has(verb)) return undefined;
  const r = repoLfs(rows);
  if (!r) return undefined;
  if (REPO_LFS_URL === 'warn') {
    console.warn(`safeGit (w6100, warn-only): would refuse git ${verb}: ${lfsWhy(r)}`);
    return undefined;
  }
  return `refused by FF Factory (w6100): ${lfsWhy(r)}`;
}

/**
 * The w6100 check for a call that is not refused and reaches no remote (w7262's review, finding 1): with a repository-set
 * git-lfs endpoint, a call that can smudge is logged ('warn'), and in 'enforce' every such call gets no LFS download
 * (GIT_LFS_SKIP_SMUDGE), as w6998 does for its keys. Answers whether to skip the smudge.
 */
export function lfsSkipSmudge(args: string[], rows: { scope: string; key: string }[], mode: 'warn' | 'enforce' = REPO_LFS_URL): boolean {
  const verb = args[splitGlobal(args).sub] ?? '';
  if (NETWORK.has(verb)) return false;
  const r = repoLfs(rows);
  if (!r) return false;
  if (mode === 'enforce') {
    // Said where a smudge was skipped, so whoever sees pointer files learns which key to remove.
    if (mayRunLfs(args)) console.warn(`safeGit (w6100): skipped the LFS download of git ${verb}: ${lfsWhy(r)}`);
    return true;
  }
  if (mayRunLfs(args)) console.warn(`safeGit (w6100, warn-only): would skip the LFS download of git ${verb}: ${lfsWhy(r)}`);
  return false;
}

/**
 * The first git call that reads `.lfsconfig` for this call, or undefined when the call cannot start git-lfs: git's own answer
 * for the worktree top (w7311: it follows core.worktree, GIT_DIR and GIT_WORK_TREE, and -C, --git-dir and --work-tree with
 * relative paths, as the call itself will), whose `.lfsconfig` is then read (lfsConfigSteps).
 */
export function lfsConfigArgs(args: string[]): string[] | undefined {
  if (!mayRunLfs(args)) return undefined;
  return [...splitGlobal(args).location, 'rev-parse', '--show-toplevel'];
}

/** The blob sha in `ls-tree` output (`<mode> blob <sha>\t<path>`). */
function lfsConfigSha(out: string): string | undefined {
  return /^\d+ blob ([0-9a-f]{40,64})\t/m.exec(out)?.[1];
}

/**
 * `ls-files -s` output (`<mode> <sha> <stage>\t<path>`): the merged entry's blob (stage 0), and the blobs of a conflict's
 * stages 1 to 3 when there is no merged one.
 */
export function lfsConfigIndex(out: string): { merged?: string; conflicted: string[] } {
  const rows = [...out.matchAll(/^\d+ ([0-9a-f]{40,64}) (\d)\t/gm)].map((m) => ({ sha: m[1], stage: m[2] }));
  const merged = rows.find((r) => r.stage === '0')?.sha;
  return { merged, conflicted: merged ? [] : [...new Set(rows.map((r) => r.sha))] };
}

/** The call that reads one `.lfsconfig` blob. */
function lfsConfigBlobArgs(args: string[], sha: string): string[] {
  return [...splitGlobal(args).location, 'config', '-z', '--blob', sha, '--get-regexp', LFSCONFIG_KEYS];
}

type GitResult = { exit: number | null; out: string };

/**
 * The git calls that read `.lfsconfig` the way git-lfs finds it (the worktree's file, else the index's, else HEAD's), as a
 * generator both runners drive: it yields each call's arguments, takes its result, and returns the scan rows. A call no
 * git-lfs can start costs nothing; with no `.lfsconfig` anywhere it costs two listings.
 */
function* lfsConfigSteps(args: string[], cwd: string | undefined): Generator<string[], string, GitResult> {
  const first = lfsConfigArgs(args);
  if (!first) return '';
  const location = splitGlobal(args).location;
  const verb = args[splitGlobal(args).sub] ?? '';
  const unread = (how: string) => console.warn(`safeGit (w6100): could not look for a .lfsconfig for git ${verb}: ${how}`);
  const t = yield first;
  if (t.exit === null) {
    unread('finding the worktree timed out or failed to start');
    return '';
  }
  // A bare repository (or no repository) has no worktree and no index: git-lfs reads HEAD's copy, so only HEAD is listed.
  const top = t.exit === 0 ? t.out.split(/\r?\n/)[0] : '';
  let blob: string[] | undefined;
  const blobs: string[][] = [];
  if (top) {
    const file = path.resolve(cwd ?? process.cwd(), top, '.lfsconfig');
    if (fs.existsSync(file)) {
      const r = yield ['config', '-z', '--file', file, '--get-regexp', LFSCONFIG_KEYS];
      return lfsConfigRows(r.exit, r.out);
    }
    const r = yield [...location, 'ls-files', '-s', '--', ':(top).lfsconfig'];
    if (r.exit !== 0) {
      unread(r.exit === null ? 'listing the index timed out or failed to start' : `listing the index exited ${r.exit}`);
      return '';
    }
    const staged = lfsConfigIndex(r.out);
    if (staged.merged) blob = lfsConfigBlobArgs(args, staged.merged);
    // w7319's review: a conflicted `.lfsconfig` (stages 1 to 3, no stage 0) is no index copy to git-lfs, which then reads
    // HEAD's. HEAD's is read below, and every conflict stage's too, whichever a git-lfs version would take.
    else for (const sha of staged.conflicted) blobs.push(lfsConfigBlobArgs(args, sha));
  }
  if (!blob) {
    const h = yield [...location, 'ls-tree', '--full-tree', 'HEAD', '--', '.lfsconfig'];
    // An unborn HEAD exits 128 and has no .lfsconfig; only a listing that never finished is logged.
    if (h.exit === null) unread('listing HEAD timed out or failed to start');
    const sha = h.exit === 0 ? lfsConfigSha(h.out) : undefined;
    blob = sha ? lfsConfigBlobArgs(args, sha) : undefined;
  }
  let rows = '';
  for (const b of blob ? [blob, ...blobs] : blobs) {
    const x = yield b;
    rows += lfsConfigRows(x.exit, x.out);
  }
  return rows;
}

/**
 * Scan rows (parseScan's form) for what a `git config -z --get-regexp` of `.lfsconfig` printed. Exit 0 or 1 (nothing set) is
 * read as it is; any other exit (a file git cannot parse) is one row that counts as set, so a broken file is not a way past.
 */
export function lfsConfigRows(exit: number | null, out: string): string {
  if (exit !== 0 && exit !== 1) return `${LFSCONFIG_SCOPE}\0(an unreadable .lfsconfig)\n\0`;
  return out
    .split('\0')
    .filter(Boolean)
    .map((kv) => `${LFSCONFIG_SCOPE}\0${kv}\0`)
    .join('');
}

/** The `.lfsconfig` rows for a call, read with `git` (a sync runner: exit code and stdout). */
export function lfsConfigSync(args: string[], cwd: string | undefined, git: (a: string[]) => GitResult): string {
  const steps = lfsConfigSteps(args, cwd);
  let step = steps.next();
  while (!step.done) step = steps.next(git(step.value));
  return step.value;
}

/** lfsConfigSync for an async runner. */
export async function lfsConfigAsync(args: string[], cwd: string | undefined, git: (a: string[]) => Promise<GitResult>): Promise<string> {
  const steps = lfsConfigSteps(args, cwd);
  let step = steps.next();
  while (!step.done) step = steps.next(await git(step.value));
  return step.value;
}

/**
 * Why a call is refused, or undefined (w5573): a repository-set `url.<base>.insteadOf` cannot be overridden by value (git takes
 * the longest matching prefix, and the repository's entry is read first, so it wins a tie), so a call that reaches a remote
 * through one is not made at all.
 */
export function refusal(args: string[], rows: { scope: string; key: string; value: string }[]): string | undefined {
  const { sub } = splitGlobal(args);
  // w6650: `remote add --fetch` writes the URL, then fetches; config that switches on only once that URL is there
  // (`includeIf "hasconfig:remote.*.url:..."` holding an uploadpack or an insteadOf) is not in the scan made before the call,
  // and the child fetch ran a planted uploadpack (measured by w6649's review on git 2.56.1). Refused in every checkout: no
  // FF Factory caller passes it, and adding the remote, then fetching it, is the same work with each step scanned.
  if (args[sub] === 'remote' && remoteAddFetches(fromVerb(args.slice(sub + 1))))
    return "refused by FF Factory (w6650): `git remote add` with --fetch fetches the new remote after writing its URL, past the fence's scan of the config (an includeIf on that URL switches on only then); run `git remote add` without -f, then `git fetch <name>`";
  const recursion = submoduleRefusal(args) ?? aliasRefusal(args, rows);
  if (recursion) return recursion;
  const jar = rows.find((r) => !TRUSTED_SCOPES.has(r.scope) && isCookieJar(r.key));
  if (jar)
    return `refused by FF Factory (w6998): the repository's own config sets ${jar.key}, which would have this call's https transfer write its cookie jar over a file the repository names; ${unsetHint(jar)}`;
  const bad = rows.find((r) => !TRUSTED_SCOPES.has(r.scope) && (isUrlRewrite(r.key) || isNetRedirect(r.key)));
  if (!bad || !NETWORK.has(args[splitGlobal(args).sub] ?? '')) return firstWinsRefusal(args, rows) ?? lfsUrlRefusal(args, rows);
  if (isNetRedirect(bad.key))
    return `refused by FF Factory (w6998): the repository's own config sets ${bad.key}, which could send this call, and its credentials, through a host it names or past the TLS check; ${unsetHint(bad)}`;
  return `refused by FF Factory (w5573): the repository's own config sets ${bad.key}, which could send this call to another remote; ${unsetHint(bad)}`;
}

/** `git config --show-scope -z --get-regexp` output: scope NUL key LF value NUL ... */
export function parseScan(out: string): { scope: string; key: string; value: string }[] {
  const parts = out.split('\0');
  const rows: { scope: string; key: string; value: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const kv = parts[i + 1];
    const nl = kv.indexOf('\n');
    rows.push({
      scope: parts[i],
      key: nl < 0 ? kv : kv.slice(0, nl),
      value: nl < 0 ? '' : kv.slice(nl + 1),
    });
  }
  return rows;
}

/** The command-scope entries that override what a scan found in a repository's own config. */
export function scannedOverrides(rows: { scope: string; key: string; value: string }[]): [string, string][] {
  const trusted = rows.filter((r) => TRUSTED_SCOPES.has(r.scope) && r.scope !== 'command');
  // `.lfsconfig` rows are not git config: nothing of them is overridden at command scope (repoLfs reads them).
  const repo = rows.filter((r) => !TRUSTED_SCOPES.has(r.scope) && r.scope !== LFSCONFIG_SCOPE);
  const out: [string, string][] = [];
  const seen = new Set<string>();
  for (const r of repo) {
    if (isAlias(r.key) || isCredential(r.key) || isUrlRewrite(r.key) || isNetRedirect(r.key) || isCookieJar(r.key) || isFirstWins(r.key) || isReadOnly(r.key) || FIXED_KEYS.has(r.key) || seen.has(r.key)) continue;
    seen.add(r.key);
    const back = trusted.filter((t) => t.key === r.key).at(-1);
    if (!back && isLfsUrl(r.key)) continue;
    out.push([r.key, back ? back.value : neutral(r.key)]);
  }
  if (repo.some((r) => isCredential(r.key))) {
    // An empty helper clears the list read so far (git's credential.c); then the user's and system's helpers in their order.
    out.push(['credential.helper', '']);
    for (const t of trusted) if (isCredential(t.key)) out.push([t.key, t.value]);
  }
  return out;
}

/** `env` with `pairs` as the first command-scope entries and the caller's own GIT_CONFIG_* entries after them. */
export function withConfigFirst(env: Env, pairs: [string, string][]): Env {
  const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  const out: Env = { ...env };
  for (let i = 0; i < n; i++) {
    delete out[`GIT_CONFIG_KEY_${i}`];
    delete out[`GIT_CONFIG_VALUE_${i}`];
  }
  const all: [string, string][] = [...pairs];
  for (let i = 0; i < n; i++) all.push([env[`GIT_CONFIG_KEY_${i}`] ?? '', env[`GIT_CONFIG_VALUE_${i}`] ?? '']);
  all.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = k;
    out[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  out.GIT_CONFIG_COUNT = String(all.length);
  return out;
}

/** Whether `cmd` is git (a bare name or a path to git or git.exe). */
export function isGit(cmd: string): boolean {
  return /^git(\.exe)?$/i.test(path.basename(cmd.replace(/\\/g, '/')));
}

const LOCATION_OPTS = new Set(['-C', '--git-dir', '--work-tree', '--namespace']);
const VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path', '--super-prefix']);
const DIFF_LIKE = new Set(['diff', 'log', 'show', 'whatchanged']);

/** The global options that say where the repository is (`-C`, `--git-dir`, ...), and where the subcommand starts. */
export function splitGlobal(args: string[]): {
  location: string[];
  sub: number;
} {
  const location: string[] = [];
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (VALUE_OPTS.has(name) && eq < 0) {
      if (LOCATION_OPTS.has(name)) location.push(a, args[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (LOCATION_OPTS.has(name) || a === '--bare') location.push(a);
    i += 1;
  }
  return { location, sub: i };
}

/**
 * `args` with `--no-ext-diff --no-textconv` after a diff-like subcommand, `--ignore-submodules=dirty` after one that takes it
 * (IGNORE_SUBMODULES_OPT), and `--quiet` last before any `--` for one whose summary looks into submodules (QUIET_OPT).
 */
export function fenceArgs(args: string[]): string[] {
  const { sub } = splitGlobal(args);
  const name = args[sub] ?? '';
  const after = [...(DIFF_LIKE.has(name) ? ['--no-ext-diff', '--no-textconv'] : []), ...(IGNORE_SUBMODULES_OPT.has(name) ? ['--ignore-submodules=dirty'] : [])];
  const out = after.length ? [...args.slice(0, sub + 1), ...after, ...args.slice(sub + 1)] : args;
  const verb = name === 'stash' ? `stash ${args[sub + 1] ?? ''}` : name;
  if (!QUIET_OPT.has(verb)) return out;
  const dash = out.indexOf('--', sub + 1);
  return dash < 0 ? [...out, '--quiet'] : [...out.slice(0, dash), '--quiet', ...out.slice(dash)];
}

/**
 * Calls that start no program a scanned key names, so they need no scan (w5991): they resolve or move refs, read config or
 * list worktrees, and never check out, diff, filter, merge, reach a remote or read an object. The fixed keys still go on every
 * call (an editor, a hook such as reference-transaction, fsmonitor). Reading an object is the trap (w5996's review): a
 * repository that plants extensions.partialClone and a promisor remote makes git lazy-fetch a missing object in a child
 * process, which runs the planted core.sshCommand; merge-base, show-ref, for-each-ref and `rev-parse X^{commit}` all did
 * (measured, git 2.56.1). So `rev-parse` skips only with plain names (no `^`, `~`, `:`, `@{`, and no `..`: `A...B` reads commits for a merge base, w6005) and options from REV_PARSE_OPTS,
 * `worktree` only as `list` and `prune` (`add` checks files out, `remove` runs status), and those calls also carry
 * GIT_NO_LAZY_FETCH=1 (git 2.45.1 on; an older git ignores it, and the list alone holds). Every scan is one more process
 * start, about a third of ffu-slot's (w5991: 266 of 861 in server/ffuSlots.test.ts). A per-repository cache of the scan was
 * not taken: an ffu slot's config is written by every worker who holds it (the shared clone's too, which the take reads), and a cache would let a key planted
 * after the first call of a run win every later call (take --wait runs for minutes), where the scan's own race is the gap
 * between two process starts.
 */
const NO_SCAN = new Set(['symbolic-ref', 'config']);
const REV_PARSE_OPTS = new Set(['--verify', '--quiet', '-q', '--abbrev-ref', '--symbolic-full-name', '--show-toplevel', '--git-dir', '--git-common-dir', '--absolute-git-dir', '--is-inside-work-tree', '--is-bare-repository', '--show-prefix', '--show-cdup', '--']);

/** Whether a call needs the scan: false only for calls that start no program a repository names (see NO_SCAN). */
export function needsScan(args: string[]): boolean {
  const { sub } = splitGlobal(args);
  const name = args[sub] ?? '';
  const rest = args.slice(sub + 1);
  // `config --blob=<object>` reads its config from an object, which lazy-fetches like any other read (w6023); git takes
  // a unique prefix of an option, so anything starting `--bl` scans.
  if (name === 'config') return rest.some((a) => a.startsWith('--bl'));
  if (NO_SCAN.has(name)) return false;
  if (name === 'worktree' && /^(list|prune)$/.test(rest[0] ?? '')) return false;
  if (name === 'rev-parse') return !rest.every((a) => (a.startsWith('-') ? REV_PARSE_OPTS.has(a) : !/[\^~:@{}\s\\*?[]|\.\./.test(a)));
  return true;
}

/** A call that skips the scan: fixed keys, and no lazy fetch of a missing object (git 2.45.1 on). */
function unscanned(args: string[], env: Env): Fenced {
  const f = fenced(args, env, '', false);
  return { ...f, env: { ...f.env, GIT_NO_LAZY_FETCH: '1' } };
}

/** What the fence's scan reads: SCANNED_KEYS, and every alias (aliasRefusal), which no override covers. */
const SCAN_KEYS = `${SCANNED_KEYS.slice(0, -2)}|alias\\..+)$`;
const isAlias = (key: string) => key.startsWith('alias.');
const scanArgs = (location: string[]) => [...location, 'config', '--show-scope', '--includes', '-z', '--get-regexp', SCAN_KEYS];

/**
 * Why a scan's rows cannot be trusted, or undefined (w6632): only a scan that ended by itself with exit 0, or with exit 1 (no
 * such key) or 128 (not a repository: git then fails the call itself) and printed nothing, read the whole config. A scan cut
 * short (its output over SCAN_MAX_BUFFER, ENOBUFS; its timeout; a signal; any other exit) holds only the rows before the cut,
 * and a key planted after 5 MiB of padding ran through the fence (measured by w6629). A missing program or folder (ENOENT)
 * passes: the call fails the same way by itself.
 */
export function scanCut(exit: number | null, why: string, out: string): string | undefined {
  if (exit === 0) return undefined;
  if ((exit === 1 || exit === 128) && out === '') return undefined;
  if (why === 'ENOENT') return undefined;
  return why || `exit ${exit}`;
}

/** The scan's output limit: a scan that prints more is cut short and refused (w6632). */
export const SCAN_MAX_BUFFER = 4 * 1024 * 1024;

/**
 * How long the scan may take before it is cut short and refused (w6632). w6834: 15 s was cut on BEAST while the whole
 * machine stalled (test processes' heartbeats ran up to 35 s late, and the scan timed out with ETIMEDOUT); the daemon's own
 * loop there was held up to 49 s in one git start (w6554). The deadline only stops a config read that hangs, so a longer
 * one costs nothing when none does; a timeout still refuses. The same 60 s as the gitlink list.
 */
export const SCAN_TIMEOUT_MS = 60_000;

let scanTimeoutMs = SCAN_TIMEOUT_MS;
/** Tests only: a shorter scan deadline (never a longer one than SCAN_TIMEOUT_MS), or the real one again. */
export function scanTimeoutForTests(ms: number = SCAN_TIMEOUT_MS): void {
  scanTimeoutMs = Math.min(ms, SCAN_TIMEOUT_MS);
}

/** scanCut's reason for a scan that ran into SCAN_TIMEOUT_MS, whichever runner ran it (w10940). */
export const SCAN_TIMED_OUT = 'timed out';

/**
 * w10940: why an execFile-style scan (execFile, the spawn thread) was cut, or undefined. Its time limit and its output limit
 * both end the program (`killed`), but only the output limit gives the error a string code (ERR_CHILD_PROCESS_STDIO_MAXBUFFER);
 * a SIGTERM from anywhere else leaves `killed` false. A scan this side ended never counts by its exit code.
 */
export function execScanCut(e: { code?: number | string | null; signal?: string | null; killed?: boolean; message: string } | null, out: string): string | undefined {
  if (!e) return undefined;
  const exit = typeof e.code === 'number' && e.code >= 0 && !e.signal && !e.killed ? e.code : null;
  return scanCut(exit, typeof e.code === 'string' ? e.code : e.killed ? SCAN_TIMED_OUT : e.signal ? `ended by ${e.signal}` : e.message, out);
}

/** The refusal of a call whose scan timed out (w10940): the config is not to blame, as far as anyone knows. */
export const scanTimedOutText = () =>
  `the fence's scan of this repository's config timed out after ${scanTimeoutMs / 1000} s, so a key it had not read would run unchecked; a slow computer (its disks or CPU busy) is the likely cause, not the config: the same call can pass once the computer has recovered`;

/** Whether this error, or one it was made from (`cause`), is a git call refused because the fence's scan timed out (w10940). */
export function isScanTimeout(e: unknown): boolean {
  for (let x = e, i = 0; x instanceof Error && i < 10; x = x.cause, i++) if ((x as { scanTimedOut?: boolean }).scanTimedOut) return true;
  return false;
}

/**
 * w6834: the exit code and stderr of a refused call that is never started: git's own form for a fatal error (exit 128,
 * `fatal: <why>`), so the reason is the whole message. The rejected option a refused call still runs with (fenced) made git
 * print `unknown option: --refused-by-...` and six lines of usage after it, and `must()` keeps only the last six lines.
 */
export const REFUSED_EXIT = 128;
export const refusedStderr = (why: string) => `fatal: ${why}\n`;

/**
 * `scanned` is false for a call that skips the scan (it starts no program, so it gets no SUBMODULE_GIT_CONFIG: a `git config`
 * read would see it); `cut` says why the scan was cut short, `linked` is the add or rm call's gitlink refusal (gitlinkCovered).
 */
/**
 * A fenced call: the arguments and environment to run git with. `refused` is set when the fence refused it: a runner that
 * can answer without starting git does (REFUSED_EXIT, refusedStderr); any other still runs git with `args`, an option git
 * rejects (exit 129), so it fails closed all the same.
 */
export interface Fenced {
  args: string[];
  env: Env;
  refused?: string;
  /** Refused because the scan ran into its time limit (w10940): the same call can pass later. */
  scanTimedOut?: boolean;
  /** The scan could not be started or was ended from outside, so nothing is known of the repository (w11039). */
  scanCut?: boolean;
  /** w11555: how this process starts git (setGitLauncher); absent: `git` itself. A runner starts what gitStart answers. */
  launch?: GitLaunch;
}

/** w11555: a program that starts git inside the worker fence: `cmd ...pre <git> ...args`, with `env` over the call's own. */
export interface GitLaunch {
  cmd: string;
  pre: string[];
  /** The git to start; default `git`, looked up on the call's PATH. */
  bin?: string;
  env?: Env;
  /** The folders a run can write (workersReach). Absent: anywhere. */
  open?: string[];
  /** Folders no run may write, inside those too. */
  shut?: string[];
}
/** Why nothing is started, and still where the runs write. */
export type GitRefusal = { refuse: string } & Pick<GitLaunch, 'open' | 'shut'>;

/**
 * w11555: every git this process starts goes through this launcher, or is refused with its reason and never started. The scan
 * below reads a worker's config before git does, so a program put there in between ran as the daemon; a project's child daemon
 * therefore starts its git, the scans too, inside the fence its workers run in (machine/childGit.ts), where such a program can do
 * no more than the worker that wrote it. Undefined: git starts as it did. Set for the project whose work sets it (projectRun.ts), as
 * are setOwnGitEnv and setNetGitEnv.
 */
export function setGitLauncher(launcher: (() => GitLaunch | GitRefusal) | undefined): void {
  projectNow().gitLauncher = launcher;
}

/** The launcher's answer now, to hand to a thread of this process (checkLane.ts laneFence). */
export const gitLauncherNow = (): GitLaunch | GitRefusal | undefined => projectNow().gitLauncher?.();

/** w11555: whether `p` is where a fenced run can write, so that this process works on it only inside the fence. False with no launcher. `l`: the launcher's answer of a moment ago, for several paths judged alike. */
export function workersReach(p: string, l = gitLauncherNow()): boolean {
  if (!l) return false;
  const at = spelled(p);
  const within = (d: string, self: boolean) => (at === d ? self : at.startsWith(d + path.sep));
  if (l.shut?.some((d) => within(spelled(d), true))) return false;
  // The folder itself stands in one no run writes. Only Seatbelt's rule for it lets a run take it away and put a link there.
  return !l.open || l.open.some((d) => within(spelled(d), process.platform === 'darwin'));
}
/** One spelling of a path, for the systems whose names differ in case alone and Windows' long form. */
const spelled = (p: string): string => {
  const at = path.resolve(process.platform === 'win32' ? p.replace(/^\\\\\?\\(?!UNC\\)/i, '') : p);
  return process.platform === 'win32' || process.platform === 'darwin' ? at.toLowerCase() : at;
};

/**
 * The environment without this process's credentials (the daemon's own token for its calls first): a program a run planted
 * inherits what the fenced git was given. It keeps GH_TOKEN and GITHUB_TOKEN, which a fetch signs in with and
 * the runs of a project that is lent a login have themselves; without one they hold no token (childOwnEnv). git's own
 * GIT_CONFIG_* are counted, so none of them is taken out.
 */
function withoutCredentials(env: Env): Env {
  const out = { ...env };
  for (const k of [...secretEnvNames(env), ...Object.keys(env).filter((n) => SECRET_NAME.test(n))]) if (!/^(?:GIT_CONFIG_\w+|GH_TOKEN|GITHUB_TOKEN)$/i.test(k)) delete out[k];
  return out;
}
const SECRET_NAME = /^FF_DAEMON_(?:TOKEN|RPC)$|(?:^|_)(?:pass|passwd|password|passphrase|pwd|secret|token|key|credentials?|auth)$|^PGPASS|^SSH_AUTH_SOCK$/i;
/** What a program other than git gets at all: where things are, whose they are and the language. */
const PLAIN_ENV = /^(?:PATH|PATHEXT|HOME|USER|LOGNAME|USERNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|ALLUSERSPROFILE|PUBLIC|PROGRAMFILES.*|COMMONPROGRAMFILES.*|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|SHELL|LANG|LANGUAGE|LC_.*|TZ|TMPDIR|TMP|TEMP)$/i;
const plainEnv = (env: Env): Env => Object.fromEntries(Object.entries(env).filter(([k]) => PLAIN_ENV.test(k)));

/** Node hands NODE_V8_COVERAGE to every child whose environment lacks it; inside the fence its folder cannot be written. */
const NO_COVERAGE = (): Env => (process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: '' } : {});

/** The program and arguments that start a fenced call: `args` when the runner changed them, `bin` when it has its own git. */
export function gitStart(f: Pick<Fenced, 'args' | 'launch'>, args: string[] = f.args, bin?: string): { cmd: string; args: string[] } {
  const l = f.launch;
  const own = bin === 'git' ? undefined : bin;
  return l ? { cmd: l.cmd, args: [...l.pre, own ?? l.bin ?? 'git', ...args] } : { cmd: own ?? 'git', args };
}

/**
 * w11555: `cmd args` started as git is, inside the worker fence: for file work in a folder a fenced run can write (fencedFiles.ts).
 * Undefined: no launcher is set. Throws where the launcher refuses, so nothing runs outside.
 */
export function launchedProgram(cmd: string, args: string[], env: Env = process.env): { cmd: string; args: string[]; env: Env } | undefined {
  const l = gitLauncherNow();
  if (!l) return undefined;
  if ('refuse' in l) throw new Error(l.refuse);
  // w11732: on Windows the launcher is already a Low copy of process.execPath (`lowStart`). Spawning process.execPath through
  // it fails with ENOENT when the daemon runs on `<root>\daemon\node-v...\node.exe`, which `noReadUpTargets` closes to Low reads.
  const directNode = cmd === process.execPath && l.pre.length === 3 && l.pre[0] === '-e' && l.pre[1] === LOW_START_SCRIPT && l.pre[2] === '--';
  return { cmd: l.cmd, args: directNode ? args : [...l.pre, cmd, ...args], env: { ...plainEnv(env), ...NO_COVERAGE(), ...l.env } };
}

/** The launcher's answer for one call: how to start git and the call's environment, or a refused call. */
function launchOf(env: Env): { launch?: GitLaunch; env: Env } | Fenced {
  const l = gitLauncherNow();
  if (!l) return { env };
  if ('refuse' in l) return { args: [`--${l.refuse.replace(/\s+/g, '-')}`], env: withConfigFirst(env, FIXED_GIT_CONFIG), refused: l.refuse };
  return { launch: l, env: { ...withoutCredentials(env), ...NO_COVERAGE(), ...l.env } };
}

function fenced(args: string[], env: Env, scanOut: string, scanned: boolean, cut?: string, linked?: string): Fenced {
  const rows = parseScan(scanOut);
  const timedOut = cut === SCAN_TIMED_OUT;
  const no = timedOut
    ? `refused by FF Factory (w6632): ${scanTimedOutText()}`
    : cut
    ? `refused by FF Factory (w6632): the fence's scan of this repository's config was cut short (${cut}), so a key after the cut would run unchecked; look at \`git config --show-scope --includes --get-regexp .\` in that repository for an oversized or hanging entry and remove it`
    : (refusal(args, rows) ?? linked);
  // A refused call still runs git, with an option it rejects (exit 129, the reason in its stderr), so every caller fails the
  // way it already handles a failed git.
  if (no)
    return {
      args: [`--${no.replace(/\s+/g, '-')}`],
      env: withConfigFirst(env, FIXED_GIT_CONFIG),
      refused: no,
      ...(timedOut ? { scanTimedOut: true } : {}),
      // The computer's failure, not the config's (w11039): the scan could not be started, or something ended it.
      ...(cut && /^(?:E(?!NOBUFS)[A-Z0-9]+|ended by .*)$/.test(cut) ? { scanCut: true } : {}),
    };
  const base = withConfigFirst(env, [...fixedFor(args), ...(scanned ? SUBMODULE_GIT_CONFIG : []), ...scannedOverrides(rows)]);
  const out = lfsSkipSmudge(args, rows) ? { ...base, GIT_LFS_SKIP_SMUDGE: '1' } : base;
  return {
    args: fenceArgs(firstWinsArgs(args, rows)),
    env: rows.some((r) => !TRUSTED_SCOPES.has(r.scope) && isNetRedirect(r.key))
      ? { ...out, GIT_NO_LAZY_FETCH: '1', GIT_LFS_SKIP_SMUDGE: '1' }
      : lazyFetchOff(rows)
        ? { ...out, GIT_NO_LAZY_FETCH: '1' }
        : out,
  };
}

/**
 * The fixed keys for this call. `git lfs install` and `git lfs update` write git-lfs's hooks into the repository's hooks
 * folder (`worker.ts install`, server/setup.ts); with core.hooksPath on FF Factory's folder they would fail (measured: "mkdir
 * .../safeGit.ts: not a directory" with a file there), so they keep the repository's own. They write hooks and run none.
 */
export function fixedFor(args: string[]): [string, string][] {
  const { sub } = splitGlobal(args);
  if (args[sub] === 'lfs' && /^(install|update)$/.test(args[sub + 1] ?? '')) return FIXED_GIT_CONFIG.filter(([k]) => k !== 'core.hooksPath');
  return FIXED_GIT_CONFIG;
}

/** The scan runs with the fixed keys in force too, so nothing it reads can start a program. */
const scanEnv = (env: Env) => withConfigFirst({ ...env, GIT_TERMINAL_PROMPT: '0' }, FIXED_GIT_CONFIG);
/**
 * The env of the `.lfsconfig` reads (w7268's review, P1): they name blobs by sha, and a blob missing from a partial clone
 * would be lazy-fetched by a child git that runs the repository's own transport config, so they never lazy-fetch.
 */
export const lfsConfigEnv = (env: Env): Env => ({ ...scanEnv(env), GIT_NO_LAZY_FETCH: '1' });

/**
 * w11548: what every git this process starts itself gets, over whatever its caller gave: a project's child daemon asks remotes
 * that a worker names, so its git finds none of the computer's logins (machine/childRuns.ts childGitHome). Undefined: as it was.
 */
export function setOwnGitEnv(env: Env | undefined): void {
  projectNow().gitEnv = env;
}
/** What setOwnGitEnv set: a daemon hands it to its agent hosts, whose guard asks remotes a worker names too. */
export const ownGitEnvNow = (): Env | undefined => projectNow().gitEnv;
const callEnv = (env: Env | undefined): Env => {
  const own = ownGitEnvNow();
  return own ? { ...projectEnv(env), ...own } : projectEnv(env);
};

/** What a daemon's git calls that can reach a remote get (w11633, machine/vaultGithub.ts): its vault GitHub token. */
export interface NetGitEnv {
  /** Settles once the first token can be known; the calls that can wait, wait for it. */
  ready(): Promise<void>;
  /** What to add to this call's environment, or undefined. */
  env(args: readonly string[], env: Env): Env | undefined;
}
export function setNetGitEnv(n: NetGitEnv | undefined): void {
  projectNow().netGitEnv = n;
}
/** A child daemon that lends no login (setOwnGitEnv) keeps its git without any. */
const asksNet = (args: string[]): boolean => projectNow().netGitEnv !== undefined && ownGitEnvNow() === undefined && LFS_VERBS.has(args[splitGlobal(args).sub] ?? '');
/** callEnv, with the daemon's vault token for a call that can reach a remote. */
const netCallEnv = (args: string[], env: Env | undefined): Env => {
  const base = callEnv(env);
  const add = asksNet(args) ? projectNow().netGitEnv!.env(args, base) : undefined;
  return add ? { ...base, ...add } : base;
};

/** The arguments and environment for a git call in a checkout a worker may have written (sync). */
export function gitFenceSync(args: string[], opts: { cwd?: string; env?: Env } = {}): Fenced {
  const l = launchOf(netCallEnv(args, opts.env));
  if ('args' in l) return l;
  const { env, launch } = l;
  const as = (f: Fenced): Fenced => (launch ? { ...f, launch } : f);
  const git = (a: string[]) => gitStart({ args: a, launch });
  if (!needsScan(args)) return as(unscanned(args, env));
  let out = '';
  try {
    const scan = git(scanArgs(splitGlobal(args).location));
    out = execFileSync(scan.cmd, scan.args, {
      cwd: opts.cwd,
      env: scanEnv(env),
      encoding: 'utf8',
      timeout: scanTimeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      maxBuffer: SCAN_MAX_BUFFER,
    });
  } catch (e) {
    const x = e as { stdout?: string; status?: number | null; signal?: string | null; code?: string };
    out = String(x.stdout ?? '');
    const exit = typeof x.status === 'number' && !x.signal && typeof x.code !== 'string' ? x.status : null;
    const cut = scanCut(exit, x.code === 'ETIMEDOUT' ? SCAN_TIMED_OUT : (x.code ?? (x.signal ? `ended by ${x.signal}` : '')), out);
    if (cut) return as(fenced(args, env, out, true, cut));
  }
  out += lfsConfigSync(args, opts.cwd, (a) => {
    const r = spawnSync(git(a).cmd, git(a).args, { cwd: opts.cwd, env: lfsConfigEnv(env), encoding: 'utf8', timeout: SCAN_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, maxBuffer: SCAN_MAX_BUFFER });
    return { exit: r.error || r.signal ? null : r.status, out: String(r.stdout ?? '') };
  });
  const list = gitlinkListArgs(args, env);
  if (!list) return as(fenced(args, env, out, true));
  let exit: number | null = 0;
  let links = '';
  try {
    links = execFileSync(git(list).cmd, git(list).args, { cwd: opts.cwd, env: gitlinkListEnv(env), encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, maxBuffer: LIST_MAX_BUFFER });
  } catch (e) {
    const x = e as { stdout?: string; status?: number | null; signal?: string | null; code?: string };
    links = String(x.stdout ?? '');
    exit = typeof x.status === 'number' && !x.signal && typeof x.code !== 'string' ? x.status : null;
  }
  return as(fenced(args, env, out, true, undefined, gitlinkCovered(args, exit, links)));
}

/** The arguments and environment for a git call in a checkout a worker may have written. */
export async function gitFence(args: string[], opts: { cwd?: string; env?: Env } = {}): Promise<Fenced> {
  if (asksNet(args)) await projectNow().netGitEnv!.ready();
  const l = launchOf(netCallEnv(args, opts.env));
  if ('args' in l) return Promise.resolve(l);
  const { env, launch } = l;
  const as = (f: Fenced): Fenced => (launch ? { ...f, launch } : f);
  const git = (a: string[]) => gitStart({ args: a, launch });
  if (!needsScan(args)) return Promise.resolve(as(unscanned(args, env)));
  return new Promise((resolve) => {
    // w6554: started from the spawn thread in the daemon (server/spawnThread.ts); BEAST's loop held 48.8 s in this spawn.
    const scan = git(scanArgs(splitGlobal(args).location));
    execFileOffThread(
      scan.cmd,
      scan.args,
      {
        cwd: opts.cwd,
        env: scanEnv(env),
        encoding: 'utf8',
        timeout: scanTimeoutMs,
        windowsHide: true,
        maxBuffer: SCAN_MAX_BUFFER,
      },
      async (e, raw) => {
        let out = String(raw ?? '');
        const cut = execScanCut(e, out);
        if (!cut)
          out += await lfsConfigAsync(
            args,
            opts.cwd,
            (a) =>
              new Promise((done) =>
                execFileOffThread(git(a).cmd, git(a).args, { cwd: opts.cwd, env: lfsConfigEnv(env), encoding: 'utf8', timeout: SCAN_TIMEOUT_MS, windowsHide: true, maxBuffer: SCAN_MAX_BUFFER }, (le, lo) =>
                  done({ exit: !le ? 0 : typeof le.code === 'number' && le.code >= 0 && !le.signal ? le.code : null, out: String(lo ?? '') }),
                ),
              ),
          );
        const list = gitlinkListArgs(args, env);
        if (cut || !list) return resolve(as(fenced(args, env, out, true, cut)));
        execFileOffThread(git(list).cmd, git(list).args, { cwd: opts.cwd, env: gitlinkListEnv(env), encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: LIST_MAX_BUFFER }, (le, links) => {
          const exit = !le ? 0 : typeof le.code === 'number' && le.code >= 0 && !le.signal ? le.code : null;
          resolve(as(fenced(args, env, out, true, undefined, gitlinkCovered(args, exit, String(links ?? '')))));
        });
      },
    );
  });
}

/**
 * The fence's environment for git that a shell runs (`bash -c "git ... | tar ..."`), where no runner of this file sees the
 * call: a refused call throws `<what> failed (128): fatal: <reason>`, so neither the shell nor git starts (w6848: taking only
 * gitFence's `.env` dropped the refusal and the call ran anyway; safeGit.test.ts's lint holds every shell-git line to this).
 */
export async function gitFenceEnv(args: string[], what: string, opts: { cwd?: string; env?: Env } = {}): Promise<Env> {
  const f = await gitFence(args, opts);
  if (f.refused !== undefined) throw Object.assign(new Error(`${what} failed (${REFUSED_EXIT}): ${refusedStderr(f.refused).trim()}`), { code: REFUSED_EXIT });
  // w11555: a shell starts its git itself, outside the launcher's fence.
  if (f.launch) throw Object.assign(new Error(`${what} failed (${REFUSED_EXIT}): this daemon starts git only inside the worker fence, and a shell would start it outside (w11555)`), { code: REFUSED_EXIT });
  return f.env;
}

/**
 * w6237: a git call whose two spawns (the fence's scan and git itself) both run on the probe thread (server/hostProbe.ts),
 * never on the caller's event loop: the guard runs inside the portal on every shell command. `bin` is the git to run (the
 * guard's trusted git), `pre` the settings that go before the fenced arguments (TRUSTED_GIT). `daemonOnly` is for a repository no
 * worker can write, its config neither: git then starts without the launcher (setGitLauncher), whose fence could not write it.
 */
export async function gitOffThread(args: string[], opts: { cwd?: string; env?: Env; timeoutMs?: number; bin?: string; pre?: string[]; daemonOnly?: boolean } = {}): Promise<RunResult> {
  if (asksNet(args)) await projectNow().netGitEnv!.ready();
  const l: { launch?: GitLaunch; env: Env; refused?: string } = opts.daemonOnly ? { env: netCallEnv(args, opts.env) } : launchOf(netCallEnv(args, opts.env));
  if (l.refused !== undefined) return { code: REFUSED_EXIT, stdout: '', stderr: refusedStderr(l.refused) };
  const { env, launch } = l;
  const git = (a: string[], timeoutMs: number, o: { cwd?: string; env: Env; maxBuffer?: number }, bin?: string) => {
    const g = gitStart({ args: a, launch }, a, bin);
    return runOffThread(g.cmd, g.args, timeoutMs, o);
  };
  let f: Fenced;
  if (!needsScan(args)) f = unscanned(args, env);
  else {
    const scan = await git(scanArgs(splitGlobal(args).location), scanTimeoutMs, { cwd: opts.cwd, env: scanEnv(env), maxBuffer: SCAN_MAX_BUFFER });
    // The probe thread answers -1 for anything but an exit (its stderr then holds execFile's message: maxBuffer, ENOENT, ...).
    const why = scan.code >= 0 ? '' : scan.timedOut ? SCAN_TIMED_OUT : /ENOENT/.test(scan.stderr) ? 'ENOENT' : scan.stderr.split('\n')[0] || 'no exit';
    const cut = scanCut(scan.code >= 0 ? scan.code : null, why, scan.stdout);
    const list = cut ? undefined : gitlinkListArgs(args, env);
    let linked: string | undefined;
    if (list) {
      const ls = await git(list, 60_000, { cwd: opts.cwd, env: gitlinkListEnv(env), maxBuffer: LIST_MAX_BUFFER });
      linked = gitlinkCovered(args, ls.code >= 0 ? ls.code : null, ls.stdout);
    }
    const lfs = cut
      ? ''
      : await lfsConfigAsync(args, opts.cwd, async (a) => {
          const r = await git(a, SCAN_TIMEOUT_MS, { cwd: opts.cwd, env: lfsConfigEnv(env), maxBuffer: SCAN_MAX_BUFFER });
          return { exit: r.code >= 0 ? r.code : null, out: r.stdout };
        });
    f = fenced(args, env, scan.stdout + lfs, true, cut, linked);
  }
  if (f.refused !== undefined) return { code: REFUSED_EXIT, stdout: '', stderr: refusedStderr(f.refused) };
  return git([...(opts.pre ?? []), ...f.args], opts.timeoutMs ?? 15_000, { cwd: opts.cwd, env: f.env }, opts.bin);
}

/** The error execFile and execFileSync give for a git that exited REFUSED_EXIT, for a refused call that never started. */
function refusedError(args: string[], why: string, f: Pick<Fenced, 'scanTimedOut' | 'scanCut'>): Error {
  const { scanTimedOut, scanCut } = f;
  const stderr = refusedStderr(why);
  return Object.assign(new Error(`Command failed: git ${args.join(' ')}\n${stderr}`), { status: REFUSED_EXIT, code: REFUSED_EXIT, signal: null, stdout: '', stderr, ...(scanTimedOut ? { scanTimedOut } : {}), ...(scanCut ? { scanCut } : {}) });
}

const cwdOf = (o?: { cwd?: string | URL }) => (o?.cwd === undefined ? undefined : String(o.cwd instanceof URL ? fileURLToPath(o.cwd) : o.cwd));

// The child_process calls, fenced. A direct `spawn('git', ...)` and its kin are refused by safeGit.test.ts outside this file.

export function gitExecFileSync(args: string[], opts: ExecFileSyncOptions & { encoding: BufferEncoding }): string;
export function gitExecFileSync(args: string[], opts?: ExecFileSyncOptions): string | Buffer;
export function gitExecFileSync(args: string[], opts: ExecFileSyncOptions = {}): string | Buffer {
  const f = gitFenceSync(args, { cwd: cwdOf(opts), env: opts.env });
  if (f.refused !== undefined) throw refusedError(args, f.refused, f);
  const g = gitStart(f);
  return execFileSync(g.cmd, g.args, { windowsHide: true, ...opts, env: f.env });
}

export function gitSpawnSync(args: string[], opts: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string>;
export function gitSpawnSync(args: string[], opts?: SpawnSyncOptions): SpawnSyncReturns<string | Buffer>;
export function gitSpawnSync(args: string[], opts: SpawnSyncOptions = {}): SpawnSyncReturns<string | Buffer> {
  const f = gitFenceSync(args, { cwd: cwdOf(opts), env: opts.env });
  if (f.refused !== undefined) {
    const err = refusedStderr(f.refused);
    const as = (x: string) => (opts.encoding && opts.encoding !== 'buffer' ? x : Buffer.from(x));
    return { pid: 0, output: [null, as(''), as(err)], stdout: as(''), stderr: as(err), status: REFUSED_EXIT, signal: null };
  }
  const g = gitStart(f);
  return spawnSync(g.cmd, g.args, { windowsHide: true, ...opts, env: f.env });
}

/** spawn('git', ...) with the fence; the scan runs synchronously so the child is returned at once. */
export function gitSpawn(args: string[], opts?: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
export function gitSpawn(args: string[], opts: SpawnOptions): ChildProcess;
export function gitSpawn(args: string[], opts: SpawnOptions = {}): ChildProcess {
  const f = gitFenceSync(args, { cwd: cwdOf(opts), env: opts.env });
  // A refused call starts git with an option it rejects: an unlaunched one reads no repository.
  const g = gitStart(f);
  return spawn(g.cmd, g.args, { windowsHide: true, ...opts, env: f.env });
}

/**
 * w11561: what git prints in a repository a worker may have written, handed to a git in a repository of the daemon's own that no
 * worker can write. `from` starts as every git here does (inside the worker fence, with no credentials); `into` starts outside it,
 * as gitOffThread's `daemonOnly` calls do, and sees of the other only its bytes. Answers the first of the two that failed.
 */
export async function gitPipe(from: { args: string[]; cwd?: string; env?: Env; input: string }, into: { args: string[]; cwd: string; env?: Env }, timeoutMs: number): Promise<RunResult> {
  const f = await gitFence(from.args, { cwd: from.cwd, env: from.env });
  if (f.refused !== undefined) return { code: REFUSED_EXIT, stdout: '', stderr: refusedStderr(f.refused) };
  const o = unscanned(into.args, callEnv(into.env));
  const g = gitStart(f);
  const reader = spawn(g.cmd, g.args, { cwd: from.cwd, env: f.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const writer = spawn('git', o.args, { cwd: into.cwd, env: o.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let late = false;
  const stop = () => {
    for (const c of [reader, writer]) {
      c.kill('SIGKILL');
      // A child of theirs that lives on would hold the pipes open, and 'close' would never come.
      for (const s of [c.stdin, c.stdout, c.stderr]) s.destroy();
    }
  };
  const ended = (c: ChildProcessWithoutNullStreams): Promise<RunResult> =>
    new Promise((resolve) => {
      let stderr = '';
      c.stderr.on('data', (b: Buffer) => (stderr = (stderr + b.toString('utf8')).slice(-4000)));
      c.stdin.on('error', () => undefined);
      c.stdout.on('error', () => undefined);
      c.stderr.on('error', () => undefined);
      c.once('error', (e) => resolve({ code: -1, stdout: '', stderr: e.message }));
      c.once('close', (code) => resolve({ code: code ?? -1, stdout: '', stderr }));
    });
  const read = ended(reader);
  const wrote = ended(writer);
  const timer = setTimeout(() => ((late = true), stop()), timeoutMs);
  let out = '';
  writer.stdout.on('data', (b: Buffer) => (out = (out + b.toString('utf8')).slice(-4000)));
  reader.stdout.pipe(writer.stdin);
  reader.stdin.end(from.input);
  const w = await wrote;
  // Nothing takes its output any more.
  if (w.code !== 0) reader.kill('SIGKILL'), reader.stdout.destroy();
  const r = await read;
  clearTimeout(timer);
  if (late) return { code: -1, stdout: '', stderr: `not done in ${Math.round(timeoutMs / 1000)} s` };
  if (r.code !== 0 && (r.stderr || w.code === 0)) return { ...r, stderr: r.stderr || `exit ${r.code}` };
  return { ...w, stdout: out };
}

/**
 * execFile('git', ...) with the fence, string output. w6554: both spawns (the fence's scan and git) start from the daemon's
 * spawn thread (server/spawnThread.ts; elsewhere it is execFile itself): on 2026-11-27 BEAST's loop was held 19-49 s in one
 * git start here (the clean-up's unpushedWorkWhy). The options are the ones that cross to that thread.
 */
export function gitExecFile(args: string[], opts: Omit<ThreadExecOptions, 'encoding'> & { encoding?: BufferEncoding }, cb: (err: Error | null, stdout: string, stderr: string) => void): void {
  gitFence(args, { cwd: opts.cwd, env: opts.env }).then((f) => {
    if (f.refused !== undefined) return cb(refusedError(args, f.refused, f), '', refusedStderr(f.refused));
    const g = gitStart(f);
    execFileOffThread(g.cmd, g.args, { windowsHide: true, ...opts, encoding: opts.encoding ?? 'utf8', env: f.env }, (e, out, err) => cb(e, String(out ?? ''), String(err ?? '')));
  });
}
