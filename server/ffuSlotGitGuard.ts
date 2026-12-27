/**
 * w9993: a git command that rewrites an ffu slot's working tree or index, run by a session that does not hold that slot, is
 * refused in the PreToolUse guard (server/guard.ts), before git runs.
 *
 * Why the slot's own hooks are not enough (machine/ffuSlotHooks, w6038): they are a reference-transaction, a pre-push and a
 * pre-rebase hook, and git has no pre-checkout hook. A `git checkout <rev>` rewrites the files and the index first and moves
 * HEAD last, so the reference-transaction hook refuses only the HEAD move, after the damage. On beast on 2026-12-19 a former
 * holder (w9860's worker) ran `cd F:/ffw/ffu-sandboxes/slot2/ffu && git checkout -q --detach origin/main` in the slot w9302's
 * worker held: the hook refused, HEAD stayed, and the holder's 8 committed files were reverted and staged, 225 files changed,
 * in the middle of its ci_local run. `reset --hard`, `restore`, `stash`, `clean` and `checkout -- <path>` do the same.
 *
 * What is judged: every git command in a command's place (after `;`, `&&`, `|`, env assignments and runners), in the folder it
 * runs in: the shell's cwd, followed through `cd`/`pushd`/`Set-Location`, then git's own `-C`, `--git-dir`, `--work-tree` and
 * GIT_DIR / GIT_WORK_TREE. Windows (`F:\ffw\...`, `F:/ffw/...`) and Git Bash (`/f/ffw/...`) spellings are the same folder.
 * A folder the text cannot follow (a variable this shell does not have, `$(...)`, after `popd`) is not judged.
 *
 * What passes: the holder's own commands (also on another branch: `git switch <its branch>` is how it goes back), every
 * read-only git command (status, log, diff, show, fetch, rev-parse, `branch`/`tag`/`stash`/`remote`/`config` in their listing
 * forms, ...), git outside the slots, and anything after `eval "$(ffu-slot take|where ...)" &&`, which moves the shell into the
 * session's own slot. A command run by a script the guard cannot read (`bash x.sh`) is not seen: the slot hooks stay as before.
 *
 * Escapes, as for the cargo fence (server/ffuSlotBuildGuard.ts): config `ffuSlotFence` "warn" turns it off, a machine with
 * no ffu-sandboxes or no ffu-slot command is left alone, an agent outside the worker fences is not fenced, and a guard that
 * throws lets the command run.
 */
import path from 'node:path';
import { expandVars, splitCommands } from './guard.ts';
import { baseName, ffuSlotFenced, inside, programAt, resolveIn, slotSetup, withoutDataHeredocs, words, type FfuSlotFenceContext } from './ffuSlotBuildGuard.ts';
import { slotWriteRefusal } from '../machine/ffuSlots.ts';

type ShellEnv = Record<string, string | undefined>;

/** git subcommands that never write the working tree, the index or a ref of the checkout (fetch writes only remote-tracking refs). */
const READ_ONLY = new Set([
  'status', 'log', 'diff', 'show', 'fetch', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'ls-remote', 'cat-file', 'blame', 'annotate',
  'describe', 'shortlog', 'grep', 'for-each-ref', 'show-ref', 'show-branch', 'merge-base', 'name-rev', 'whatchanged', 'count-objects',
  'help', 'version', 'var', 'check-ignore', 'check-attr', 'check-ref-format', 'check-mailmap', 'diff-tree', 'diff-files', 'diff-index',
  'cherry', 'range-diff', 'verify-commit', 'verify-tag', 'verify-pack', 'fsck', 'merge-tree', 'difftool', 'get-tar-commit-id', 'instaweb',
]);

/** git's own options before the subcommand that take the next word as their value. */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path', '--attr-source']);

const positionals = (args: string[]) => args.filter((a) => !a.startsWith('-'));
const has = (args: string[], ...flags: string[]) => args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith('--') && a.startsWith(f + '=')));

/** Whether `git <sub> <args>` only reads. Unknown subcommands (an alias included) count as writes. Exported for tests. */
export function gitReadOnly(sub: string | undefined, args: string[]): boolean {
  if (sub === undefined) return true; // `git`, `git --version`
  if (has(args, '-h', '--help')) return true;
  if (READ_ONLY.has(sub)) return true;
  const first = positionals(args)[0];
  switch (sub) {
    case 'branch': {
      if (has(args, '-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description', '-t', '--track', '--no-track', '--create-reflog')) return false;
      return !positionals(args).length || has(args, '-l', '--list', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--show-current');
    }
    case 'tag':
      if (has(args, '-d', '--delete', '-a', '--annotate', '-s', '--sign', '-u', '--local-user', '-m', '--message', '-F', '--file', '-f', '--force')) return false;
      return !positionals(args).length || has(args, '-l', '--list', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at');
    case 'stash':
      return first === 'list' || first === 'show';
    case 'worktree':
      return first === 'list';
    case 'reflog':
      return first === undefined || first === 'show' || first === 'exists';
    case 'notes':
      return first === undefined || first === 'list' || first === 'show';
    case 'remote':
      return first === undefined || first === 'show' || first === 'get-url';
    case 'submodule':
      return first === undefined || first === 'status' || first === 'summary';
    case 'sparse-checkout':
      return first === 'list';
    case 'lfs':
      return first !== undefined && ['ls-files', 'status', 'env', 'version', 'logs', 'locks'].includes(first);
    case 'symbolic-ref':
      return !has(args, '-d', '--delete') && positionals(args).length <= 1;
    case 'config':
      if (first === 'get' || first === 'list') return true;
      if (has(args, '--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '-l', '--list')) return true;
      return !has(args, '--unset', '--unset-all', '--add', '--replace-all', '--rename-section', '--remove-section', '-e', '--edit') && positionals(args).length === 1;
    case 'clean':
      return has(args, '-n', '--dry-run');
    case 'apply':
      return !has(args, '--apply', '--index', '--cached', '-3', '--3way') && has(args, '--check', '--stat', '--numstat', '--summary');
    case 'format-patch':
      // w11653: `--stdout <range>` and nothing else: another option (`-o`, `--no-stdout`, one that takes the next word) can write files.
      // The range is plain characters, so no shell expands it into more words (`{a,--no-stdout}`, `$X`, PowerShell's `@x`). The
      // words after it may only send its output to a file.
      return args[0] === '--stdout' && args.length > 1 && /^\w[\w./~^@+-]*$/.test(args[1]) && /^(?: \d?>>? ?[^\s>-]\S*)*$/.test(args.slice(2).map((a) => ` ${a}`).join(''));
    case 'archive':
      return !has(args, '-o', '--output');
    default:
      return false;
  }
}

/** The folders `git` at `w[at]` works on (its tree and its repository), and its subcommand with the words after it. */
function gitTarget(w: string[], at: number, dir: string | undefined, known: boolean, vars: ShellEnv): { dirs: (string | undefined)[]; sub?: string; args: string[] } {
  let gitDir = known ? dir : undefined;
  let tree: { at?: string } | undefined;
  let repo: { at?: string } | undefined;
  for (const x of w.slice(0, at)) {
    const a = /^\(*(GIT_DIR|GIT_WORK_TREE)=(.*)$/i.exec(x);
    if (!a) continue;
    const v = { at: known ? resolveIn(dir, a[2], vars) : undefined };
    if (a[1].toUpperCase() === 'GIT_DIR') repo = v;
    else tree = v;
  }
  let i = at + 1;
  while (i < w.length && w[i].startsWith('-') && w[i] !== '-') {
    const eq = /^(--git-dir|--work-tree)=(.*)$/i.exec(w[i]);
    const opt = eq ? eq[1].toLowerCase() : w[i];
    const value = eq ? eq[2] : GIT_VALUE_OPTS.has(w[i]) ? w[i + 1] : undefined;
    if (opt === '-C') gitDir = gitDir !== undefined || /^[/~$]|^[a-zA-Z]:/.test(value ?? '') ? resolveIn(gitDir, value ?? '', vars) : undefined;
    else if (opt === '--git-dir' || opt === '--work-tree') {
      const v = { at: value !== undefined && (gitDir !== undefined || /^[/~$]|^[a-zA-Z]:/.test(value)) ? resolveIn(gitDir, value, vars) : undefined };
      if (opt === '--git-dir') repo = v;
      else tree = v;
    }
    i += eq || !GIT_VALUE_OPTS.has(w[i]) ? 1 : 2;
  }
  // the files it rewrites are the work tree's (the folder itself when only a repository is named); its refs are the repository's
  return { dirs: [tree ? tree.at : gitDir, repo ? repo.at : undefined], sub: w[i]?.toLowerCase(), args: w.slice(i + 1) };
}

/**
 * w11653: whether a rescue branch is this session's, as FF Factory names them (`rescue/ffu-slot/slot2-<session>-<sha>`): the
 * first 8-digit hex part of its name is the session's id, so another session's branch never counts by what follows.
 */
export function ownRescueBranch(branch: string, session: string | undefined): boolean {
  return !!session && /^[0-9a-f]{8}$/.test(session) && /^rescue\/[\w./-]+$/.test(branch) && !branch.includes('..') && branch.split(/[/-]/).find((p) => /^[0-9a-f]{8}$/.test(p)) === session;
}

/**
 * w11653: a folder written out in full, the same folder to this guard and to the shell: no blank, no `..` (a shell and git
 * read it differently past a link), and on Windows a drive (`/tmp` and `/f/x` are other folders in PowerShell or Git Bash).
 */
export const fullPath = (platform: NodeJS.Platform = process.platform): string => {
  const p = String.raw`${platform === 'win32' ? '[A-Za-z]:/' : '(?:[A-Za-z]:)?/'}(?!\S*\.\.)[\w./+@-]+`;
  return `(?:${p}|"${p}"|'${p}')`;
};

/**
 * w11653: `[cd <slot> &&] git [-C <slot>] push origin <full sha>:refs/heads/rescue/...<own session>...`, the one push a worker may make from
 * a slot no session holds: it adds a safety copy of a commit and changes neither the checkout nor any other branch. The
 * slot's pre-push hook holds it to a new branch (machine/ffuSlotHooks/slot-guard.sh), so it is the whole command: nothing
 * beside it can turn that hook off.
 */
export function isRescuePush(command: string, session: string | undefined, platform?: NodeJS.Platform): boolean {
  const dir = fullPath(platform);
  const to = new RegExp(String.raw`^\s*(?:cd[ \t]+${dir}[ \t]*&&[ \t]*)?git[ \t]+(?:-C[ \t]+${dir}[ \t]+)?push[ \t]+origin[ \t]+[0-9a-f]{40}:refs/heads/([\w./-]+)\s*$`).exec(command)?.[1];
  return !!to && ownRescueBranch(to, session);
}

/** w11653: the forms that work, for a worker whose slot was released while it still needed a commit in it. */
const releasedSlotNote = (session: string) =>
  ` Work of yours still in it: go back with \`eval "$(ffu-slot take --branch <your branch>)"\`, or keep one commit from here with \`git -C <slot checkout> push origin <full 40-character sha>:refs/heads/rescue/ffu-slot/<name>-${session}\` (a new branch, this form only, as the whole command, the path in full with forward slashes, on Windows from the drive) or \`git -C <slot checkout> format-patch --stdout <base>..<sha> > "$TMPDIR/work.patch"\` (w11653).`;

export function slotGitRefusalNote(sub: string): string {
  if (sub === 'format-patch') return ' (w11653: format-patch writes its files into the checkout. To read the commits, `git -C <slot checkout> format-patch --stdout <base>..<sha> > "$TMPDIR/work.patch"` runs from any session.)';
  if (sub === 'push') return ' (w9993: refused before git runs.)';
  return ` (w9993: refused before git runs: \`git ${sub}\` rewrites the files and the index before the slot's own hook can refuse its HEAD move, so on beast it reverted a holder's work while the hook said "refused". Read-only git there (status, log, diff, show, fetch) still runs.)`;
}

/**
 * Why `cmd` (run in `cwd`) is refused because it runs a git write in an ffu slot this session does not hold, or undefined.
 * Only when the fence is on (config ffuSlotFence "on", server/guard.ts).
 */
export function checkFfuSlotGitWrite(cmd: string, cwd: string | undefined, ctx: FfuSlotFenceContext): string | undefined {
  if (!/\bgit\b/i.test(cmd)) return undefined;
  try {
    if (!ctx.root || !ctx.session || !ffuSlotFenced(ctx)) return undefined;
    const root = ctx.root;
    const slots = path.join(root, 'ffu-sandboxes');
    const text = withoutDataHeredocs(cmd);
    const vars: ShellEnv = { ...ctx.env };
    // a Git Bash cwd (`/f/ffw/...`) is the same folder as `F:/ffw/...`
    let dir: string | undefined = cwd === undefined ? undefined : (resolveIn(undefined, cwd, {}) ?? cwd);
    let known = dir !== undefined;
    let pos = 0;
    for (const seg of splitCommands(text)) {
      const at0 = text.indexOf(seg.trim(), pos);
      if (at0 >= 0) pos = at0 + seg.trim().length;
      const w = words(seg.trim());
      const at = programAt(w);
      const assigns = at < 0 ? w : w[at] === 'export' ? w.slice(at + 1) : [];
      for (const a of assigns) {
        const m = /^\(*([A-Za-z_]\w*)=(.*)$/.exec(a);
        if (m) vars[m[1]] = expandVars(m[2], vars);
      }
      if (at < 0) continue;
      const setup = slotSetup(w, at);
      if (setup) {
        // the take's env lines cd into the session's own slot (only through `&&`: a failed take prints `false`); not judged after
        if (setup === 'enter' && at0 >= 0 && /^[\s)]*&&/.test(text.slice(pos))) {
          dir = undefined;
          known = false;
        }
        continue;
      }
      const prog = w[at].replace(/^\(+/, '');
      const lower = prog.toLowerCase();
      if (['cd', 'pushd', 'chdir', 'set-location', 'sl', 'push-location'].includes(lower)) {
        const arg = w.slice(at + 1).find((x) => !x.startsWith('-'))?.replace(/\)+$/, '');
        if (arg === undefined) {
          dir = undefined; // `cd` alone: home
          known = false;
          continue;
        }
        const r = known || /^[/~$]|^[a-zA-Z]:/.test(arg) ? resolveIn(known ? dir : undefined, arg, vars) : undefined;
        dir = r;
        known = r !== undefined;
        continue;
      }
      if (['popd', 'pop-location'].includes(lower)) {
        dir = undefined;
        known = false;
        continue;
      }
      if (baseName(prog) !== 'git') continue;
      const g = gitTarget(w, at, dir, known, vars);
      if (gitReadOnly(g.sub, g.args)) continue;
      for (const d of g.dirs) {
        if (d === undefined || !inside(d, slots)) continue;
        const other = slotWriteRefusal(d, ctx.session, `\`git ${g.sub}\``);
        // the holder on another branch is not refused here: `git switch <its branch>` is how it goes back (w6038's hooks still judge it)
        if (!other || /\bon branch \S+ in ffu slot\b/.test(other)) continue;
        const released = other.includes('which no session holds');
        if (released && isRescuePush(cmd, ctx.session)) continue;
        return other + slotGitRefusalNote(g.sub ?? '') + (released ? releasedSlotNote(ctx.session) : '');
      }
    }
    return undefined;
  } catch {
    // a bug in the fence must not lock a worker out of its shell
    return undefined;
  }
}
