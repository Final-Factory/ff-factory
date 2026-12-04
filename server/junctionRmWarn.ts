/**
 * w6266 (lothsahn: "w6264 follow-up: warn-only guard for rm -r over a tree holding a junction on Windows"). On a Windows
 * worker, Git Bash's `rm -rf` on a folder holding a junction deletes the folder the junction points at, then fails on the
 * junction (w6252 on BEAST; w6264 and w6266 on LothDesktop, measured). In a worker session every junction, whether `cmd /c mklink /J`,
 * PowerShell's `New-Item -ItemType Junction` or Node's `symlinkSync(..., 'junction')` made it, stores its target as
 * `\??\Global\X:\...`. lstat calls that a plain folder; a folder entry read with `readdir({ withFileTypes: true })` calls it
 * a link (w5915). The worker prompt says to delete a folder with `rd /s /q` on Windows (w6264). This check is the backstop
 * for habit. Before an `rm -r` runs, it walks each target folder within a budget, and when it finds a link it logs one line
 * and tells the agent to use `rd`.
 *
 * w8067 (lothsahn: "w6266 enforce step: refuse (or rewrite to rd) an rm -r over a tree holding a junction on Windows"), after
 * a quiet warn week (2026-11-27 to 12-04 on LothDesktop and BEAST: 0 real hits, 0 likely false positives, 1 unfinished walk
 * of a node_modules): with config `junctionRmFence` "on" (unset: on) the guard REFUSES such a command and names the `rd`
 * command; "warn" (the recovery switch, an owner's key set from the portal, read at each worker's next turn) only warns, as
 * in w6266. A walk that runs out of budget warns and lets the command run in both modes. The budget is per command (one
 * deadline and entry count across every target), each folder is read entry by entry (`opendirSync`/`readSync`, so a huge
 * flat folder stops at the budget too), and an `rm` inside `bash -c "..."` or `sh -c '...'` is read as well.
 */
import fs from 'node:fs';
import path from 'node:path';
import { statements, unquote, verbOf, words, SUBSTITUTION } from './rootFence.ts';

/** The walk's budget: a Library-sized tree (hundreds of thousands of entries) must not stall the hook. */
export const WALK_MAX_ENTRIES = 20_000;
export const WALK_MAX_MS = 200;

/** One budget for a whole command: every target's walk counts against it (w8067). */
export interface WalkBudget {
  entries: number;
  deadline: number;
  maxEntries: number;
  now: () => number;
}

export function walkBudget(ctx: JunctionRmContext = {}): WalkBudget {
  const now = ctx.now ?? Date.now;
  return { entries: 0, deadline: now() + (ctx.maxMs ?? WALK_MAX_MS), maxEntries: ctx.maxEntries ?? WALK_MAX_ENTRIES, now };
}

const spent = (b: WalkBudget) => b.entries > b.maxEntries || b.now() > b.deadline;

export interface JunctionRmContext {
  /** The shell's working folder. */
  cwd?: string;
  /** The shell's variables (TMPDIR, TMP, TEMP, HOME). */
  env?: Record<string, string | undefined>;
  maxEntries?: number;
  maxMs?: number;
  now?: () => number;
}

/** What the walk of one target found. */
export interface LinkFound {
  /** The target as the command named it, resolved. */
  target: string;
  /** The first link inside it (or the target itself). */
  link: string;
  /** Whether lstat also calls it a link: then Git Bash may well remove only the link (a likely false positive). */
  lstatLink: boolean;
}

export interface JunctionRmResult {
  found: LinkFound[];
  /** Targets whose walk ran out of budget before it finished with no link found: not known either way. */
  unfinished: string[];
}

/** The shells whose `-c` string is read as a command too (w8067). */
const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh']);
/** A shell's option cluster that carries `c` (`-c`, `-lc`, `-ec`). */
const DASH_C = /^-[a-zA-Z]*c[a-zA-Z]*$/;

/** The text of a `-c` word as the shell hands it on: single quotes literal, double quotes with `\"`, `\\`, `\$` and `\`` unescaped. */
export function shellString(w: string): string {
  let out = '';
  let q = '';
  for (let i = 0; i < w.length; i++) {
    const c = w[i];
    if (q === "'") {
      if (c === "'") q = '';
      else out += c;
    } else if (q === '"') {
      if (c === '"') q = '';
      else if (c === '\\' && i + 1 < w.length && '"\\$`'.includes(w[i + 1])) out += w[++i];
      else out += c;
    } else if (c === '"' || c === "'") q = c;
    else if (c === '\\' && i + 1 < w.length) out += w[++i];
    else out += c;
  }
  return out;
}

/** Words before a command that leave it the command: shell keywords, `!`, and runners with no options taken here. */
const PREFIX_WORDS = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'exec', 'nohup', 'time', 'command']);

const RECURSIVE = (a: string) => a === '--recursive' || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a);

/** A path as an `rm` word names it, made absolute in Windows form, or undefined when the text does not say. */
export function rmTargetPath(raw: string, ctx: JunctionRmContext): string | undefined {
  let p = unquote(raw).trim();
  if (!p) return undefined;
  const env = ctx.env ?? {};
  p = p.replace(/^(?:\$\{?(TMPDIR|TMP|TEMP|HOME)\}?|~)(?=$|[\\/])/, (_m, v: string | undefined) => env[v ?? 'HOME'] ?? '$');
  // Another variable, a substitution or a glob: not judged (the walk would guess at the shell's expansion).
  if (/[$`*?[\]{}]/.test(p)) return undefined;
  p = p.replace(/\\/g, '/');
  p = p.replace(/^\/cygdrive\/([a-zA-Z])(?=\/|$)/, '$1:').replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
  if (/^[a-zA-Z]:$/.test(p)) p += '/';
  if (!/^[a-zA-Z]:\//.test(p)) {
    if (p.startsWith('/')) return undefined; // an MSYS path that is no drive (/tmp, /usr): where it points is the shell's
    const cwd = ctx.cwd?.replace(/\\/g, '/').replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:');
    if (!cwd || !/^[a-zA-Z]:\//.test(cwd)) return undefined;
    p = `${cwd}/${p}`;
  }
  return path.win32.normalize(p.replace(/^[a-z]:/, (d) => d.toUpperCase()));
}

/**
 * The subshell brackets of one pipeline stage (w8083, review w8093): each `(` that starts a word outside quotes opens one,
 * each `)` outside quotes closes one, after the word's quotes too (`git commit -m "msg")`). A `$( … )`, `$(( … ))` or a
 * function's `()` is no subshell of this shell and is skipped whole.
 */
export function subshellParens(stage: string): { opens: number; closes: number } {
  let opens = 0;
  let closes = 0;
  let q = '';
  for (let i = 0; i < stage.length; i++) {
    const c = stage[i];
    if (q) {
      if (c === q) q = '';
      else if (q === '"' && c === '\\') i++;
      continue;
    }
    if (c === '\\') i++;
    else if (c === '"' || c === "'") q = c;
    else if (c === '$' && stage[i + 1] === '(') {
      // Skip to the bracket that closes it, quotes inside included.
      let depth = 0;
      let iq = '';
      for (i++; i < stage.length; i++) {
        const d = stage[i];
        if (iq) {
          if (d === iq) iq = '';
          else if (iq === '"' && d === '\\') i++;
        } else if (d === '\\') i++;
        else if (d === '"' || d === "'") iq = d;
        else if (d === '(') depth++;
        else if (d === ')' && --depth === 0) break;
      }
    } else if (c === '(' && stage[i + 1] === ')') i++; // `f()`: a function's header
    else if (c === '(' && (i === 0 || /[\s(;&|!]/.test(stage[i - 1]))) opens++;
    else if (c === ')') closes++;
  }
  return { opens, closes };
}

/** The folders each `rm -r` / `rm -rf` of a command names (Git Bash's rm only: rd and Remove-Item keep a junction's target). */
export function rmRecursiveTargets(cmd: string, ctx: JunctionRmContext, depth = 0): string[] {
  const out: string[] = [];
  let cwd = ctx.cwd;
  // w8083: the folder before each open `(`; a `cd` inside a subshell ends at its `)`. A `)` with no `(` here forgets the folder.
  const saved: (string | undefined)[] = [];
  for (const stages of statements(cmd)) {
    // Each stage of a pipeline runs in its own subshell: a `cd` there does not carry on.
    const before = cwd;
    for (let stage of stages) {
      // Each stage starts in the folder the pipeline started in (review w8093: `cd sub | rm -rf x` runs rm in `.`).
      if (stages.length > 1) cwd = before;
      const { opens, closes } = subshellParens(stage);
      for (let k = opens; k > 0; k--) saved.push(cwd);
      for (let n = 0; n < 5 && stage.search(SUBSTITUTION) >= 0; n++) stage = stage.replace(SUBSTITUTION, '$$SUB');
      const ws = words(stage);
      // w8074: a subshell's or group's brackets are no words of the command (`(rm -rf a)`, `{ rm -rf a; }`).
      const w = ws.map((x) => x.replace(/^\(+/, '').replace(/\)+$/, '')).filter((x) => x && x !== '{' && x !== '}');
      judge: {
        let i = 0;
        for (;;) {
          const x = w[i] === undefined ? '' : unquote(w[i]).toLowerCase();
          if (!x) break;
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i]) || PREFIX_WORDS.has(x)) i++;
          // A runner and its options: `timeout 10 rm`, `nice -n 5 rm`, `env -i rm`, `sudo -u x rm`.
          else if (x === 'timeout' || x === 'nice' || x === 'sudo' || x === 'env') {
            i++;
            while (w[i] !== undefined && /^-/.test(unquote(w[i]))) {
              const o = unquote(w[i++]);
              if (/^-[nuUgCkspt]$|^--(user|group|signal|kill-after|adjustment)$/.test(o) && w[i] !== undefined) i++;
            }
            if (x === 'timeout' && w[i] !== undefined && /^[0-9.]+[smhd]?$/.test(unquote(w[i]))) i++;
          } else break;
        }
        const verb = w[i] ? verbOf(w[i]) : '';
        const args = w.slice(i + 1);
        // w8074: `eval "rm -rf a"` runs its words as a command.
        if (verb === 'eval' && depth < 3) {
          const inner = args.map(shellString).join(' ');
          out.push(...rmRecursiveTargets(inner, { ...ctx, cwd }, depth + 1));
          // w8083: a `cd` in eval's string changes this shell's folder; where to is not followed, so it is forgotten.
          if (/(?:^|[;&|(\n{]|\b(?:then|do|else)\s)\s*(?:cd|pushd|popd)(?:$|\s)/.test(inner)) cwd = undefined;
          break judge;
        }
        if (verb === 'cd' || verb === 'pushd') {
          const t = args.map(unquote).find((a) => !a.startsWith('-'));
          cwd = t ? rmTargetPath(t, { ...ctx, cwd }) : undefined;
          break judge;
        }
        // w8067: `bash -c "rm -rf ..."` runs its string as a command, in the same folder.
        if (SHELLS.has(verb) && depth < 3) {
          const c = args.findIndex((a) => DASH_C.test(unquote(a)));
          if (c >= 0 && args[c + 1] !== undefined) out.push(...rmRecursiveTargets(shellString(args[c + 1]), { ...ctx, cwd }, depth + 1));
          break judge;
        }
        if (verb !== 'rm') break judge;
        let flags = true;
        let recursive = false;
        const paths: string[] = [];
        for (const raw of args) {
          const a = unquote(raw);
          if (flags && a === '--') flags = false;
          else if (flags && a.startsWith('-') && a.length > 1) recursive ||= RECURSIVE(a);
          else paths.push(raw);
        }
        if (!recursive) break judge;
        for (const raw of paths) {
          const p = rmTargetPath(raw, { ...ctx, cwd });
          if (p) out.push(p);
        }
      }
      for (let k = closes; k > 0; k--) cwd = saved.length ? saved.pop() : undefined;
    }
    if (stages.length > 1) cwd = before;
  }
  return out;
}

/**
 * Each entry of `dir`, read one at a time (w8067: one readdirSync of a huge flat folder is not bounded by the budget), until
 * `visit` returns true or the budget runs out. Returns 'stop', 'spent' or 'done'; an unreadable folder is 'done'.
 */
function eachEntry(dir: string, b: WalkBudget, visit: (e: fs.Dirent) => boolean): 'stop' | 'spent' | 'done' {
  let h: fs.Dir;
  try {
    h = fs.opendirSync(dir);
  } catch {
    return 'done'; // gone, not a folder, or unreadable: rm will say so itself
  }
  try {
    for (let e = h.readSync(); e; e = h.readSync()) {
      b.entries++;
      if (visit(e)) return 'stop';
      if (spent(b)) return 'spent';
    }
    return 'done';
  } catch {
    return 'done';
  } finally {
    try {
      h.closeSync();
    } catch {
      /* closed */
    }
  }
}

const lstatIsLink = (p: string) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * The first link at or inside `target`, by folder entries, within the budget. `undefined` link: none found; `done` false:
 * the budget ran out first. Never follows a link.
 */
export function firstLink(target: string, ctx: JunctionRmContext = {}, b: WalkBudget = walkBudget(ctx)): { link?: string; done: boolean } {
  if (spent(b)) return { done: false };
  const parent = path.dirname(target);
  if (parent !== target) {
    // The target itself, by its entry in its parent (lstat misses the `\??\Global\` form).
    const name = path.basename(target).toLowerCase();
    let self: boolean | undefined;
    const r = eachEntry(parent, b, (e) => {
      if (e.name.toLowerCase() !== name) return false;
      self = e.isSymbolicLink();
      return true;
    });
    if (self) return { link: target, done: true };
    if (r === 'spent') return { done: false };
  }
  const stack = [target];
  while (stack.length) {
    if (spent(b)) return { done: false };
    const dir = stack.pop()!;
    let link: string | undefined;
    const r = eachEntry(dir, b, (e) => {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        link = p;
        return true;
      }
      if (e.isDirectory()) stack.push(p);
      return false;
    });
    if (link) return { link, done: true };
    if (r === 'spent') return { done: false };
  }
  return { done: true };
}

/** What a command's `rm -r` targets hold. Never throws: a bug here must not cost a worker its shell. */
export function junctionRmScan(cmd: string, ctx: JunctionRmContext): JunctionRmResult {
  const res: JunctionRmResult = { found: [], unfinished: [] };
  try {
    if (!/(?:^|[\s;&|(`'"/\\])rm(?:\.exe)?\s/.test(cmd)) return res;
    const b = walkBudget(ctx); // w8067: one budget for the whole command
    for (const target of rmRecursiveTargets(cmd, ctx)) {
      const r = firstLink(target, ctx, b);
      if (r.link) res.found.push({ target, link: r.link, lstatLink: lstatIsLink(r.link) });
      else if (!r.done) res.unfinished.push(target);
    }
  } catch {
    /* fail open: nothing found, the command runs */
  }
  return res;
}

const more = (found: LinkFound[]) => (found.length > 1 ? ` (${found.length - 1} more target${found.length > 2 ? 's' : ''} of this command hold links too.)` : '');
/** A drive's root (`V:\`): its path ends in a backslash, which bash reads as `\"` inside quotes, and it is never a folder to delete (w8083). */
const DRIVE_ROOT = /^[a-zA-Z]:[\\/]*$/;
const rdRoute = (t: string) =>
  DRIVE_ROOT.test(t)
    ? `${t} is a drive's root: never delete it; delete only the folders on it you made, each with \`cmd //c rd //s //q "<folder>"\`, which removes a junction and keeps its target.`
    : `Delete a folder with \`cmd //c rd //s //q "${t}"\` (or \`Remove-Item -LiteralPath "${t}" -Recurse -Force\` in PowerShell): it removes the junction and keeps its target.`;

/** The note the agent reads before its command runs (config junctionRmFence "warn"). */
export function junctionRmMessage(found: LinkFound[]): string {
  const f = found[0];
  return (
    `Warning (the command still runs): ${f.target} holds a link, ${f.link}. On Windows, Git Bash's \`rm -rf\` goes through a junction ` +
    `and deletes the folder it points at, then fails on the junction. ${rdRoute(f.target)} ` +
    `If this rm already ran, check that the folder the link pointed at is still whole, and say in your report what it removed.` +
    more(found)
  );
}

/** Why the command is refused (w8067, config junctionRmFence "on"). */
export function junctionRmRefusal(found: LinkFound[]): string {
  const f = found[0];
  return (
    `Refused (w8067): ${f.target} holds a link, ${f.link}. On Windows, Git Bash's \`rm -rf\` goes through a junction and deletes the ` +
    `folder it points at, then fails on the junction. ${rdRoute(f.target)} Run the rest of the command again without this rm.` +
    more(found)
  );
}

/** The note for a walk that ran out of budget: not known either way, so the command runs (w8067). */
export function junctionRmUnfinishedNote(unfinished: string[]): string {
  const t = unfinished[0];
  return (
    `Note (the command still runs): ${t} is too big to check for a junction before \`rm -r\` runs. On Windows, Git Bash's \`rm -rf\` ` +
    `goes through a junction and deletes the folder it points at. If it may hold one (a node_modules a tool linked, a folder you ran ` +
    `mklink /J in), delete ${DRIVE_ROOT.test(t) ? 'only the folders on it you made, each with `cmd //c rd //s //q "<folder>"`,' : `it with \`cmd //c rd //s //q "${t}"\``} next time.`
  );
}

/**
 * The line a 'junctionRm' signal carries (arg { line }), or undefined when it is not one: it crossed a machine link, so it is
 * checked, kept to one line and capped.
 */
const SIGNAL_LINE_PREFIXES = ['junction rm warn (w6266, warn): ', 'junction rm (w8067, refused): ', 'junction rm (w8067, warn): ', 'w6815 remote branch delete allowed: '];

export function junctionRmSignalLine(arg: unknown): string | undefined {
  const line = arg && typeof arg === 'object' ? (arg as { line?: unknown }).line : undefined;
  // w6815: the guard's remote branch delete audit line rides the same signal (sandboxGuard's one log), so it is kept too.
  if (typeof line !== 'string' || !SIGNAL_LINE_PREFIXES.some((p) => line.startsWith(p))) return undefined;
  return line.replace(/[\r\n]+/g, ' ').slice(0, 4000);
}

/**
 * The one log line per command, with its outcome (w8067): "refused" when the guard refused it, "warn" when it ran (the fence
 * is "warn", or the only finds are unfinished walks). For counting hits and likely false positives (`lstatLink=true`).
 */
export function junctionRmLogLine(session: string | undefined, r: JunctionRmResult, refused = false): string | undefined {
  if (!r.found.length && !r.unfinished.length) return undefined;
  const hits = r.found.map((f) => `hit target=${JSON.stringify(f.target)} link=${JSON.stringify(f.link)} lstatLink=${f.lstatLink}`);
  const open = r.unfinished.map((t) => `unfinished target=${JSON.stringify(t)}`);
  return `junction rm (w8067, ${refused ? 'refused' : 'warn'}): ${session ?? '-'} ${[...hits, ...open].join(' ')}`;
}
