import fs from 'node:fs';
import path from 'node:path';

/**
 * w11186: a worker may force-delete what it made in its own temp folder although the computer's owner blocks forced deletes.
 *
 * A person's own Claude Code settings may hold a deny rule such as `Bash(rm -rf *)`. FF Factory carries a person's settings
 * into the workers' Claude folders (claudeHome.ts carrySettings), and Claude Code applies a deny rule before everything
 * else: over bypass mode, over a hook's `allow` and over the session's own answer (tempDelete.ts), with no reason given
 * (measured on Claude Code with a fake API, 2026-12-25). Ben, asked whether his rule binds the workers too: "Yes, let
 * workers delete inside their own temp folder only, and keep my block everywhere else."
 *
 * So the rule stays in every settings file, untouched. When a Bash command holds a delete such a rule blocks, the guard hook
 * reads the command here first:
 * - every delete in it proven to be inside the session's own temp folder: the hook hands Claude Code the command with each
 *   delete written as `(cd -P '<real parent>' && <still there> && rm -r -f -- './<name>')`, which the rule's text does not
 *   match. What runs is what was judged: no variable is left for the shell to expand to something else, and the delete goes
 *   by name from the folder the shell stands in, so a link put on the path after this check is not followed.
 * - anything else: refused by the hook with the reason and what to do instead, or, when this file does not recognise the
 *   delete, left alone, and the rule refuses it as before.
 * On a computer whose settings hold no such rule nothing here acts. On Windows every such delete is refused with the `rd` form
 * to use, which the folder rules there already ask for: Git Bash's rm deletes through a junction (junctionRmWarn.ts).
 * Known and accepted: a disk mounted deep inside a folder being deleted is not noticed.
 *
 * Proven is narrow on purpose: the whole command must be plain statements, deletes of written-out paths and a few commands
 * that look (`BESIDE`), in a grammar this file and every shell read alike (`plain`).
 */
export interface OwnTempDeleteContext {
  /** The worker's shell environment: TMPDIR, TMP, TEMP and FF_SESSION_ID are read from it. */
  env: Record<string, string | undefined>;
  /** The deny rules in force (denyRules). */
  rules: string[];
  platform?: NodeJS.Platform;
}

export type OwnTempDelete = { kind: 'none' } | { kind: 'run'; command: string } | { kind: 'refuse'; reason: string };

/** The `permissions.deny` list of a settings.json; none when it cannot be read. */
export function denyRules(settingsFile: string): string[] {
  try {
    const deny = (JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '')) as { permissions?: { deny?: unknown } }).permissions?.deny;
    return Array.isArray(deny) ? deny.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** A `Bash(rm …)` rule as a test of one statement's text: `rm -rf *` and `rm -rf:*` take any ending, `*` anything. */
function rmRule(rule: string): RegExp | undefined {
  const body = /^Bash\((rm\b.*)\)$/s.exec(rule.trim())?.[1].trim();
  if (!body) return undefined;
  const ending = /(?::\*|\s\*)$/;
  const text = body
    .replace(ending, '')
    .split('*')
    .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'))
    .join('.*');
  return new RegExp(`^${text}${ending.test(body) ? '(?:\\s.*)?' : ''}$`, 's');
}

interface Piece {
  start: number;
  end: number;
  text: string;
}

/** The command's simple statements with their places in it, split at `;`, `&`, `|` and newlines outside quotes. */
function pieces(cmd: string): Piece[] | undefined {
  const out: Piece[] = [];
  let quote = '';
  let from = 0;
  const push = (to: number) => {
    const raw = cmd.slice(from, to);
    const text = raw.trim();
    if (!text) return;
    const start = from + raw.indexOf(text);
    out.push({ start, end: start + text.length, text });
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ';' || c === '\n' || c === '|' || (c === '&' && cmd[i - 1] !== '>' && cmd[i + 1] !== '>')) {
      push(i);
      from = i + 1;
    }
  }
  if (quote) return undefined;
  push(cmd.length);
  return out;
}

/** Commands that may stand beside a delete. */
const BESIDE = /^(?:(?:echo|ls|du|df|pwd|true|wc|head|tail|grep|cut|cat|stat|cd|ff-leftovers)(?=\s|$)|ffu-slot\s+release(?=\s|$)|git\s+(?:-C\s+(?:"[^"]*"|[^\s"']+)\s+)?(?:status|rev-parse)(?=\s|$))/;
/** What may stand before a command word in a statement; only for finding a blocked delete, never for passing one. */
const BEFORE =
  /^(?:(?:(?:do|then|else|if|while|until|time|nohup|command|sudo|env)\s+|[!{(]\s*)|timeout\s+(?:-\S+\s+)*\S+\s+|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"']*)\s+)+/;
const FLAGS = /^(?:-[rRfv]+|--(?:recursive|force|verbose))$/;
const TEMP_VAR = /^\$(?:\{(TMPDIR|TMP|TEMP)\}|(TMPDIR|TMP|TEMP)(?!\w))/;
const QUIET = /(?:\s+(?:[12&]?>\s*\/dev\/null|2>&1))+$/;

/**
 * Whether every shell reads the command as `pieces` does, with nothing in it that runs or writes: no escape, substitution,
 * group, function, glob qualifier, comment, or redirect but to /dev/null, and no variable but these. A nested quote in
 * `"${x:-"'"}"` hid a whole statement from `pieces`, and `ls () (ln -s ...)` ran one (this rule's review).
 */
function plain(cmd: string): boolean {
  const live = (text: string) => /[$`\\\r\0]/.test(text.replace(/\$(?:\{(?:TMPDIR|TMP|TEMP|HOME|PWD)\}|(?:TMPDIR|TMP|TEMP|HOME|PWD)(?![\w[])|\?)/g, '_'));
  const bare = cmd
    .replace(/"([^"]*)"|'[^']*'/g, (_, double?: string) => (double !== undefined && live(double) ? '`' : '_'))
    .replace(/(?:^|(?<=[\s;|]))[12&]?>\s*\/dev\/null(?=[\s;&|]|$)|(?<=\s)2>&1(?=[\s;&|]|$)/g, '');
  return !live(bare) && !/[()<>!]|(?<!\$)\{|(?:^|[\s;&|])[#=]/.test(bare);
}

const real = (p: string): string | undefined => {
  try {
    // The system's own resolution: a Windows junction is not always followed by Node's JavaScript one (tempDelete.ts, w5915).
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
};
const present = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    // Only "not there" is not there: a folder this process may not look into is not proven.
    return !['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
  }
};
const tidy = (p: string | undefined) => (p ?? '').replace(/\/+$/, '');

interface Word {
  text: string;
  quote: string;
}

/** Words of one delete, each quoted whole, or bare; anything mixed is not read. */
function wordsOf(text: string): Word[] | undefined {
  const out: Word[] = [];
  let rest = text;
  while (rest) {
    const m = /^(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?:\s+|$)/.exec(rest);
    if (!m) return undefined;
    out.push(m[1] !== undefined ? { text: m[1], quote: '"' } : m[2] !== undefined ? { text: m[2], quote: "'" } : { text: m[3], quote: '' });
    rest = rest.slice(m[0].length);
  }
  return out;
}

interface OwnTemp {
  tmp: string;
  real: string;
  /** The disk it is on: a volume mounted inside it is not the session's own. */
  dev: number;
}

/** The session's own temp folder, `…/ffa-<session>` (cleanup.ts sessionTempDir), or why it has none. */
function ownTemp(ctx: OwnTempDeleteContext): OwnTemp | { why: string } {
  const tmp = tidy(ctx.env.TMPDIR);
  const session = ctx.env.FF_SESSION_ID ?? '';
  if (!tmp || !/^[\w-]+$/.test(session)) return { why: '$TMPDIR is unset or empty, so this session has no temp folder of its own' };
  const at = real(tmp);
  if (!at) return { why: `your temp folder ${tmp} does not exist` };
  // The folder itself swapped for a link to another session's folder or a sandbox resolves to another name.
  if (path.basename(tmp) !== `ffa-${session}` || path.basename(at) !== `ffa-${session}`) return { why: `$TMPDIR (${tmp}) is not this session's own temp folder` };
  if (fs.lstatSync(tmp).isSymbolicLink()) return { why: `$TMPDIR (${tmp}) is a link` };
  return { tmp, real: at, dev: fs.lstatSync(at).dev };
}

/** The real parent folder and the name one word means, when strictly inside the temp folder with links followed; else why not. `gone`: nothing is there. */
function ownPath(word: Word, own: OwnTemp, ctx: OwnTempDeleteContext): { parent: string; name: string; path: string; gone: boolean } | { why: string } {
  const shown = word.text || 'an empty path';
  let p = word.text;
  const v = word.quote === "'" ? null : TEMP_VAR.exec(p);
  if (v) {
    const name = v[1] ?? v[2];
    const value = tidy(ctx.env[name]);
    if (!value) return { why: `$${name} is unset or empty` };
    if (value !== own.tmp) return { why: `$${name} is not your temp folder` };
    p = own.tmp + p.slice(v[0].length);
  }
  if (/[$`*?[\]{}()<>~!'"\\]/.test(p) || [...p].some((c) => c < ' ')) return { why: `${shown} has a wildcard, another variable or a special character` };
  if (!p.startsWith('/')) return { why: `${shown} is not written from $TMPDIR or as a full path` };
  if (tidy(p) === own.tmp) return { why: `${shown} is the temp folder itself` };
  if (!p.startsWith(`${own.tmp}/`)) return { why: `${shown} is not inside your temp folder` };
  const names = p.slice(own.tmp.length + 1).split('/');
  if (names.some((n) => !n || n === '.' || n === '..')) return { why: `${shown} has an empty, "." or ".." part, or ends in a slash` };
  let cur = own.tmp;
  let parent = own.real;
  for (const [i, n] of names.entries()) {
    cur += `/${n}`;
    if (!present(cur)) return { parent, name: n, path: cur, gone: true };
    const at = real(cur);
    if (!at || !at.startsWith(`${own.real}/`)) return { why: `${shown} goes through a link that leads out of your temp folder (to drop a link alone: plain \`rm "<link>"\`)` };
    if (fs.lstatSync(cur).dev !== own.dev) return { why: `${shown} is on another disk mounted there` };
    if (i < names.length - 1) parent = at;
  }
  return { parent, name: names[names.length - 1], path: cur, gone: false };
}

/** One delete statement rewritten with the paths judged, or why it is not proven. */
function ownDelete(text: string, own: OwnTemp, ctx: OwnTempDeleteContext, blocked: (text: string) => boolean): { command: string } | { why: string } {
  const quiet = QUIET.exec(text)?.[0] ?? '';
  const words = wordsOf(quiet ? text.slice(0, -quiet.length) : text);
  if (!words) return { why: 'a path is only partly in quotes' };
  const flags = new Set<string>();
  const targets: Exclude<ReturnType<typeof ownPath>, { why: string }>[] = [];
  let options = true;
  let named = false;
  for (const w of words.slice(1)) {
    if (options && w.text === '--') options = false;
    else if (options && w.text.startsWith('-')) {
      // A Mac's rm reads a flag after a path as a name, so the rewritten form would delete more than was typed.
      if (named) return { why: `the flag ${w.text} comes after a path` };
      if (!FLAGS.test(w.text)) return { why: `it uses the flag ${w.text}` };
      for (const f of w.text.startsWith('--') ? w.text[2] : w.text.slice(1)) flags.add(f.toLowerCase());
    } else {
      named = true;
      const r = ownPath(w, own, ctx);
      if ('why' in r) return r;
      if (!r.gone) targets.push(r);
      else if (!flags.has('f')) return { why: `${w.text} is not there` };
    }
  }
  if (!named) return { why: 'it names no path' };
  // `rm -f` of what is not there does nothing and succeeds.
  if (!targets.length) return { command: `true${quiet}` };
  const rm = ['rm', ...[...flags].map((f) => `-${f}`), '--'].join(' ');
  if (blocked(`${rm} x`)) return { why: "the owner's rule blocks every form of this delete" };
  const steps: string[] = [];
  // One inside another goes with it; deleted on its own afterwards it would fail as missing.
  const outer = targets.filter((t) => !flags.has('r') || !targets.some((o) => `${t.parent}/`.startsWith(`${o.parent}/${o.name}/`)));
  for (const parent of new Set(outer.map((t) => t.parent))) {
    if (/['\\]/.test(parent) || /[\r\n]/.test(parent)) return { why: `the real path of your temp folder, ${parent}, cannot be written safely` };
    const names = outer.filter((t) => t.parent === parent).map((t) => `'./${t.name}'`);
    // The system's answer, not $PWD: zsh's own record of the path can miss a folder swapped during the cd (the review's race).
    steps.push(`(cd -P '${parent}' && { [ "$(/bin/pwd -P)" = '${parent}' ] || { echo 'w11186: the folder changed since it was checked; nothing deleted' >&2; false; }; } && ${rm} ${names.join(' ')})`);
  }
  return { command: `${steps.length > 1 ? `{ ${steps.join(' && ')}; }` : steps[0]}${quiet}` };
}

const refusal = (why: string, tmp: string | undefined, win: boolean) =>
  `Refused (w11186): the settings of this computer's owner block forced deletes (rm -rf), and a worker is let past that only inside its own temp folder${tmp ? `, ${tmp}` : ''}. This command was not let past: ${why}. What to do: ` +
  (tmp ? `delete what you made there with \`${win ? 'cmd //c rd //s //q "$(cygpath -w "$TMPDIR/<name>")"' : 'rm -rf "$TMPDIR/<name>"'}\` as a command of its own, each path written out. ` : '') +
  "Leave anything else where it is and say so in your report: FF Factory's clean-up removes your temp folder after your work ends. " +
  'Do not look for a way around this for anything else, and do not raise a card to a person about temp files.';

/** What to do with a Bash command under the deny rules of this computer's owner. */
export function ownTempDelete(cmd: string, ctx: OwnTempDeleteContext): OwnTempDelete {
  if (!/\brm\b/.test(cmd)) return { kind: 'none' };
  const rules = ctx.rules.map(rmRule).filter((x): x is RegExp => !!x);
  if (!rules.length) return { kind: 'none' };
  const blocked = (text: string) => rules.some((r) => r.test(text));
  // Text is not a command: escaped characters, here-document bodies and comments are taken out before looking for a delete.
  const bare = cmd
    .replace(/<<-?[ \t]*\\?(['"]?)([^\s'"<>;&|()]+)\1([^\n]*)\n[\s\S]*?(?:\n[ \t]*\2(?=\n|$)|$)/g, '$3')
    .replace(/\\[\s\S]/g, '_')
    .replace(/("[^"]*"|'[^']*')|(^|[\s;&|])#[^\n]*/g, (_, quoted?: string, before?: string) => quoted ?? before ?? '');
  const nested = bare.replace(/'[^']*'/g, "''").match(/(?:\$\(|`)[^)`]*/g) ?? [];
  const all = [bare, ...nested.map((x) => x.replace(/^(?:\$\(|`)/, ''))].flatMap((x) => pieces(x) ?? []);
  // No statement recognised as blocked: Claude Code decides, and the owner's rule still stands there.
  if (!all.some((x) => blocked(x.text) || blocked(x.text.replace(BEFORE, '')))) return { kind: 'none' };
  const win = (ctx.platform ?? process.platform) === 'win32';
  const own = ownTemp(ctx);
  if ('why' in own) return { kind: 'refuse', reason: refusal(own.why, undefined, win) };
  if (win) return { kind: 'refuse', reason: refusal("on Windows Git Bash's rm deletes through a junction, so a folder goes with rd", own.tmp, win) };
  const refuse = (why: string): OwnTempDelete => ({ kind: 'refuse', reason: refusal(why, own.tmp, win) });
  if (cmd.length > 4000) return refuse('it is too long to check');
  const stmts = pieces(cmd);
  if (!stmts) return refuse('its quotes do not close');
  let out = '';
  let at = 0;
  for (const s of stmts) {
    if (!/^rm(?=\s|$)/.test(s.text)) {
      if (!BESIDE.test(s.text)) return refuse(`it also runs \`${s.text.slice(0, 60)}\`, and a delete must stand alone or beside plain commands that look`);
      continue;
    }
    const r = ownDelete(s.text, own, ctx, blocked);
    if ('why' in r) return refuse(r.why);
    out += cmd.slice(at, s.start) + r.command;
    at = s.end;
  }
  if (!plain(cmd)) return refuse('it holds a substitution, a group, an escape, a comment, another variable or a redirect to a file');
  return { kind: 'run', command: out + cmd.slice(at) };
}
