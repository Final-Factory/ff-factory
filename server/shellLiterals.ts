/**
 * w11653: `H='Accept: application/vnd.github.raw'; gh api -H "$H" "repos/o/r/contents/x"`, read as if the value stood where
 * `$H` does, so the repo guard (w8934, server/guard.ts, docs/github-authority.md) judges the call the shell will make.
 *
 * It only ever makes a command plainer: the result is judged by every rule, exactly as if the worker had written it out, and
 * `R=Final-Factory/ff-factory; gh pr edit 1 -R "$R"` is refused for the same reason as its written-out form.
 *
 * A name is filled in only where its value is certain. So this lists what it reads, never what it does not: everything from
 * the command's start to the call is plain assignments and a few simple commands, in the grammar below, one after another.
 * The first thing outside it (a backslash, `$(`, `${x:=y}`, `#`, `&`, a bracket, `if`, `printf`, `eval`) ends the reading, and
 * the guard refuses the variables from there on as before. Bash and zsh (the Bash tool on a Mac) read this grammar the same.
 *
 * One bracket is read (w11666): `( gh api "repos/$R/x" )`, a single `gh api` read alone in a subshell, which may end in `&`. It
 * starts with the values set before it and can change none of the shell's own, so the reading goes on after it.
 */

/** `$NAME` or `${NAME}`. zsh reads `$H[1]` and `$H:h` as more than the name, and `$Hé` as another name. */
const VAR = String.raw`\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*(?![\w[:]|[^\x00-\x7f]))`;
const SINGLE = String.raw`'[^']*'`;
const DOUBLE = String.raw`"(?:[^"\\$${'`'}]|${VAR})*"`;
/** Characters no shell splits, globs or expands. */
const CHAR = String.raw`[\w./:@%+,=-]`;
/** One statement: words, `>` redirections and a line carried on by a backslash after a blank. */
const STATEMENT = new RegExp(String.raw`(?:${SINGLE}|${DOUBLE}|${VAR}|\d?>>?(?:&\d)?|${CHAR}|[ \t]|(?<=[ \t])\\\n)+`, 'y');
const SEPARATOR = /(?:;(?!;)|&&|\|\|?(?!&)|\n|$)/y;
/** What may follow a subshell: a separator, or the `&` that runs it beside the rest (not `&>`, nor zsh's `&|` and `&!`). */
const AFTER_SUBSHELL = /[ \t]*(?:;(?![;&|])|&&|\|\|?(?!&)|&(?![&>|!])|\n|$)/y;
const ASSIGNMENT = new RegExp(String.raw`([A-Za-z_]\w*)=((?:${SINGLE}|${DOUBLE}|${VAR}|${CHAR})*)(?:[ \t]+|$)`, 'y');
const EXPANDED = new RegExp(`${SINGLE}|${DOUBLE}|${VAR}`, 'g');

/** The calls whose variables are filled in. */
const CALL = /^gh[ \t]+(?:api|pr[ \t]+edit)(?=[ \t])/;
/** The one call read in a subshell: `gh api` with no flag that writes. */
const API_CALL = /^gh[ \t]+api(?=[ \t])/;
const WRITE_FLAG = /(?:^|[\s'"])(?:-(?!-)\S*[xf]|--(?:method|field|raw-field|input))/i;
/** Commands that may stand before the call: in the grammar above none can set a shell variable. */
const HARMLESS = /^(?:cd|gh|git|ff-pr|echo|cat|head|tail|grep|jq|ls|wc|date|sleep|mkdir|true|false)(?=[ \t]|$)/;
const PLAIN_SET = /^set[ \t]+[-+][eux]+(?:o[ \t]+pipefail)?$/;

/** The values that are filled in: one word of plain characters, or a header the GitHub API takes for a read. */
const WORD = /^(?![=-])[\w./:@+,=-]+$/;
const HEADER = /^(?:Accept|X-GitHub-Api-Version): ?(?!-)[\w.+-]+(?:\/[\w.+-]+)?(?:[,;] ?(?!-)[\w.+=-]+(?:\/[\w.+-]+)?)*$/i;
/** Values that make a call other than it looks: another path, another method, a word zsh expands (`a:=ls`). */
const TURNS = /\.\.|:=|method-?override/i;
/** Names a shell gives a meaning or a value of its own, or that change what gh and git do. */
const SPECIAL =
  /^(?:BASH\w*|ZSH\w*|HIST\w*|PS\d|COMP\w*|OPT\w*|LC_\w*|EPOCH\w*|TTY\w*|GH_\w*|GITHUB_\w*|GIT_\w*|FF_\w*|FFU_DIR|IFS|PATH|CDPATH|FPATH|ENV|S?RANDOM|SECONDS|LINENO|E?UID|E?GID|USERNAME|PPID|PWD|OLDPWD|HOME|REPLY|MAPFILE|DIRSTACK|FUNCNAME|GROUPS|SHELL\w*|SHLVL|COLUMNS|LINES|ERRNO|POSIXLY_CORRECT|GLOBIGNORE|FIGNORE|MODULE_PATH|MANPATH|WORDCHARS|KEYTIMEOUT|HOST|_|path|cdpath|fpath|fignore|manpath|module_path|mailpath|watch|psvar|status|argv|pipestatus|options|commands|functions|aliases|parameters|signals|prompt|histchars|reply|match|mbegin|mend)$/;

const certain = (v: string | undefined) => v !== undefined && (WORD.test(v) || HEADER.test(v)) && !TURNS.test(v);

/** The assignments of a statement that is nothing else, with the value where it is plain; undefined for any other statement. */
function assignments(s: string): { name: string; value?: string }[] | undefined {
  const out: { name: string; value?: string }[] = [];
  for (ASSIGNMENT.lastIndex = 0; ASSIGNMENT.lastIndex < s.length; ) {
    const m = ASSIGNMENT.exec(s);
    if (!m) return undefined;
    const value = /^'([^']*)'$/.exec(m[2])?.[1] ?? /^"([^"$]*)"$/.exec(m[2])?.[1] ?? m[2];
    out.push({ name: m[1], value: certain(value) ? value : undefined });
  }
  return out.length ? out : undefined;
}

/** The call with the names in `known` filled in where the shell expands them itself. */
function filled(s: string, known: Map<string, string>): string {
  const value = (v: string) => known.get(v.replace(/^\$\{?|\}$/g, ''));
  return s.replace(EXPANDED, (t) => {
    if (t[0] === "'") return t;
    if (t[0] === '"') return t.replace(new RegExp(VAR, 'g'), (v) => value(v) ?? v);
    const v = value(t);
    return v !== undefined && WORD.test(v) ? v : t;
  });
}

/** `command` with the variables of its `gh api` and `gh pr edit` calls written out, where their values are certain. */
export function withLiteralVars(command: string): string {
  if (!/\bgh[ \t]+(?:api|pr[ \t]+edit)\b/.test(command) || !/\$/.test(command)) return command;
  // A shell off Windows keeps a CR, so a backslash before CR LF joins no lines there.
  if (command.includes('\r')) return command;
  const s = command;
  const known = new Map<string, string>();
  let out = '';
  let at = 0;
  let before = ''; // the separator the statement follows
  let sure = true; // the statement before, joined by `&&`, cannot have failed
  for (let i = 0; i < s.length; ) {
    while (/[ \t\n]/.test(s[i] ?? '')) i++;
    const open = s[i] === '(';
    if (open) do i++; while (/[ \t]/.test(s[i] ?? ''));
    STATEMENT.lastIndex = i;
    const m = STATEMENT.exec(s);
    if (!m) break;
    const end = i + m[0].length;
    const text = m[0].trimEnd();
    if (open) {
      const call = filled(m[0], known);
      if (s[end] !== ')' || !API_CALL.test(text) || WRITE_FLAG.test(call)) break;
      AFTER_SUBSHELL.lastIndex = end + 1;
      const next = AFTER_SUBSHELL.exec(s);
      if (!next) break;
      out += s.slice(at, i) + call;
      at = end;
      sure = false;
      before = next[0].trim() || next[0].slice(-1);
      i = end + 1 + next[0].length;
      continue;
    }
    SEPARATOR.lastIndex = end;
    const sep = SEPARATOR.exec(s);
    if (!sep) break;
    const after = sep[0];
    const set = assignments(text);
    if (set) {
      if (set.some((a) => SPECIAL.test(a.name))) break;
      const runs: boolean = (!before || before === ';' || before === '\n' || (before === '&&' && sure)) && (!after || after === ';' || after === '\n' || after === '&&');
      for (const a of set) {
        if (runs && a.value !== undefined) known.set(a.name, a.value);
        else known.delete(a.name);
      }
      sure = runs;
    } else {
      if (CALL.test(text)) {
        out += s.slice(at, i) + filled(m[0], known);
        at = end;
      } else if (!HARMLESS.test(text) && !PLAIN_SET.test(text)) break;
      sure = false;
    }
    before = after;
    i = end + after.length;
    if (!after) break;
  }
  const done = out + s.slice(at);
  return done === s ? command : done;
}
