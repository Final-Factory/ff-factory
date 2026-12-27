/**
 * w11598: how the repo guard (w8934, server/guard.ts, docs/github-authority.md) reads the line that enters an ffu slot,
 * `eval "$(ffu-slot where)"; cd "${FFU_DIR:?no ffu slot}" || exit 1; git push origin HEAD`, as the skills and `ffu-slot` teach it.
 *
 * The guard cannot run `ffu-slot`, so it reads the command once for each way the line can end, each written out as plain
 * text it already knows how to judge, and any refusal refuses the command:
 *  - once per slot the line may name (ShellContext.ffuSlots): the eval sets FFU_DIR to that checkout and enters it;
 *  - once for a line that failed: the shell stays in its old folder. `${FFU_DIR:?}` ends the command there when it is empty
 *    (measured in bash; zsh documents the same for a shell that is not interactive), so what follows it is left out of that
 *    reading, only where the text shows that it runs in the command's own shell.
 * w11653: the failed reading is left out when that old folder is in no repository and nothing in the command could leave it or
 * make one there (staysOut): git, gh and ff-pr then find no repository to change, and what the command names is judged per slot.
 * Whatever is not plainly this line is not read at all (undefined), and the guard judges the command as written.
 */

/** One simple command at the top level of a shell command: its text's place, and the operators on either side. */
interface Statement {
  start: number;
  end: number;
  before: string;
  /** The operator after it; '' at the end of the command; undefined when the scan stopped inside it. */
  after?: string;
  /** It expands `${FFU_DIR:?...}` in the shell itself, not in a `$(...)`. */
  guarded: boolean;
}

/** `${NAME:?text}`, its text plain. */
const REQUIRED = /\$\{(\w+):\?[^}'"`$\\\r\n]*\}/g;
const REQUIRED_FFU_DIR = /^\$\{FFU_DIR:\?[^}'"`$\\\r\n]*\}/;
/** `${NAME}` and `${NAME:?text}`, read as one unit. */
const PLAIN_BRACES = /^\$\{\w+(?::\?[^}'"`$\\\r\n]*)?\}/;
/** Any `${...}` with no quote, `$` or escape in it: where it ends is certain. */
const ANY_BRACES = /^\$\{[^}'"`$\\]*\}/;
/** Words that start something other than a simple command. */
const COMPOUND = /^(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|select|function|coproc|time|repeat|foreach|end|\[\[|\{|\})$/;
/** The slot line itself: literal arguments, its messages dropped or kept in the worker's own temp folder. */
const SLOT_LINE = /^eval[ \t]+"\$\([ \t]*ffu-slot[ \t]+(where|take)((?:[ \t]+[\w./=-]+)*)(?:[ \t]+2>[ \t]*(?:\/dev\/null|"\$TMPDIR\/[\w.-]+"|\$TMPDIR\/[\w.-]+))?[ \t]*\)"(?:[ \t]+2>[ \t]*\/dev\/null)?$/;
/** Commands before the line that could change what `ffu-slot` runs or answers. */
const TAMPERS = /^(?:\w+=\S*\s+)*(?:builtin\s+|command\s+)?(?:source|\.|eval|alias|hash|enable|exec|trap)(?:\s|$)/;
const TAMPERED_ENV = /\b(?:PATH|BASH_ENV|ENV|FF_\w+)\+?=/i;

/** The end of a double-quoted string or a `$(...)` that starts before `i`, or -1 when it cannot be told. */
function skipNested(s: string, i: number, close: '"' | ')'): number {
  for (; i < s.length; i++) {
    const c = s[i];
    if (c === close) return i + 1;
    if (c === '`') return -1;
    if (c === '\\') i++;
    else if (c === '$' && s[i + 1] === '(') {
      i = skipNested(s, i + 2, ')') - 1;
      if (i < 0) return -1;
    } else if (c === '$' && s[i + 1] === '{') {
      const m = ANY_BRACES.exec(s.slice(i));
      if (!m) return -1;
      i += m[0].length - 1;
    } else if (close === ')') {
      if (c === '"') {
        i = skipNested(s, i + 1, '"') - 1;
        if (i < 0) return -1;
      } else if (c === "'") {
        i = s.indexOf("'", i + 1);
        if (i < 0) return -1;
      } else if (c === '(' || c === '#' || (c === '<' && s[i + 1] === '<') || /^case\b/.test(s.slice(i, i + 5))) return -1;
    }
  }
  return -1;
}

/**
 * The simple commands at the top level of `s`, in order, up to the first text this does not read for certain (a subshell, a
 * compound command, a heredoc, a backtick, an open quote): the last one then has no `after`.
 */
function statements(s: string): Statement[] {
  const out: Statement[] = [];
  let before = '';
  let start = -1;
  let guarded = false;
  let last = 0;
  const end = (after: string | undefined) => {
    if (start >= 0) out.push({ start, end: last, before, after, guarded });
    // `a &&` and a newline: the list goes on, so an empty command keeps the operator before it.
    if (start >= 0 || !/^(?:&&|\|\|?)$/.test(before)) before = after ?? '';
    start = -1;
    guarded = false;
  };
  const stop = () => {
    if (start < 0) start = last = s.length;
    end(undefined);
    return out;
  };
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (c === '\\' && s[i + 1] === '\n') {
      i += 2;
      continue;
    }
    const wordStart = i === 0 || /[\s;&|]/.test(s[i - 1]);
    if (c === '#' && wordStart) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && s[i + 1] !== '>' && !/(?<!\\)[<>]$/.test(s.slice(Math.max(0, i - 2), i)))) {
      const op = c === '|' && s[i + 1] === '&' ? '|&' : (c === '&' || c === '|') && s[i + 1] === c ? c + c : c;
      if (c === ';' && /[;&|]/.test(s[i + 1] ?? '')) return stop();
      i += op.length;
      end(op === '|&' ? '|' : op === '\n' ? ';' : op);
      continue;
    }
    if (c === '(' || c === ')' || c === '`' || (c === '<' && s[i + 1] === '<')) return stop();
    if (start < 0) {
      if (COMPOUND.test(/^[^\s;&|]*/.exec(s.slice(i))![0])) return stop();
      start = i;
    }
    if ((c === '{' || c === '}') && wordStart && /^[\s;&|]?$/.test(s[i + 1] ?? '')) return stop();
    let next = i + 1;
    if (c === '\\') next = i + 2;
    else if (c === "'") next = s.indexOf("'", i + 1) + 1;
    else if (c === '"') {
      next = skipNested(s, i + 1, '"');
      if (next > 0) {
        // `${FFU_DIR:?}` in the string itself: outside any `$(...)`, whose own shell is the one that would end.
        for (let j = i + 1; j < next; j++) {
          if (s[j] === '\\') j++;
          else if (s[j] === '$' && s[j + 1] === '(') j = skipNested(s, j + 2, ')') - 1;
          else if (REQUIRED_FFU_DIR.test(s.slice(j, next))) guarded = true;
        }
      }
    } else if (c === '$') {
      if (s[i + 1] === '(') next = skipNested(s, i + 2, ')');
      else if (s[i + 1] === "'") return stop();
      else if (s[i + 1] === '{') {
        const m = PLAIN_BRACES.exec(s.slice(i));
        if (!m) return stop();
        if (REQUIRED_FFU_DIR.test(m[0])) guarded = true;
        next = i + m[0].length;
      }
    }
    if (next <= 0) return stop();
    i = last = next;
  }
  end('');
  return out;
}

/** `s` from `from` on, as it runs when the slot line set no FFU_DIR: without what `${FFU_DIR:?}` then stops. */
function withoutStopped(s: string, list: Statement[], first: number, line: Statement): string {
  let out = `${s.slice(0, line.start)}:`;
  let at = line.end;
  for (let i = first; i < list.length; i++) {
    const st = list[i];
    // In a pipeline, or after `||`, the shell that ends is not this one, or the command may not run.
    if (!st.guarded || st.after === undefined || st.after === '|' || st.before === '|' || st.before === '||') continue;
    // A list that ends in `&` runs in a shell of its own. One the scan does not see the end of: any lone `&` counts.
    let e = i;
    while (e < list.length - 1 && /^(?:&&|\|\|?)$/.test(list[e].after ?? '')) e++;
    if (list[e].after === '&') continue;
    if (list[e].after === undefined && s.slice(st.end).replace(/&&|(?<!\\)[<>]&|&>/g, '').includes('&')) continue;
    // Run whatever came before: the command ends here.
    if (st.before !== '&&') return `${out}${s.slice(at, st.start)}:`;
    // After `&&`: it ends the command, or an earlier part failed and the rest of the `&&` chain does not run either.
    let c = i;
    while (c < list.length - 1 && /^(?:&&|\|)$/.test(list[c].after ?? '')) c++;
    if (list[c].after === undefined || /^(?:&&|\|)$/.test(list[c].after!)) continue;
    out += `${s.slice(at, st.start)}:`;
    at = list[c].end;
    i = c;
  }
  return out + s.slice(at);
}

/** `${NAME:?text}` as `${NAME}`: the same value, and a shell that finds none ends the command instead of going on. */
export const withoutRequired = (command: string) => command.replace(REQUIRED, '${$1}');

/** `"$FFU_DIR"` or `"${FFU_DIR:?no slot}"`: with FFU_DIR empty, `cd ""` and `git -C ""` stay in the folder. Unquoted, cd goes home. */
const QUOTED_DIR = String.raw`"(?:\$FFU_DIR|\$\{FFU_DIR(?::\?[^}'"${'`'}$\\\r\n]*)?\})"`;
/** An argument of the one command after the line: plain, quoted, or a file in the worker's temp folder. */
const ARGUMENT = String.raw`(?:'[^'\\\r\n]*'|"(?:[^"\\$${'`'}\r\n]|\$TMPDIR(?!\w)|\$\{TMPDIR\})*"|[\w./:@+,=-]+)`;
/** What may follow the slot line for `staysOut`: `cd "$FFU_DIR"`, then one push or pull request command, its output cut or not. */
const REST = new RegExp(
  String.raw`^[ \t]*(?:\|\|[ \t]*exit(?:[ \t]+1)?[ \t]*)?(?:;|&&|\n)\s*(?:cd[ \t]+${QUOTED_DIR}[ \t]*(?:\|\|[ \t]*exit(?:[ \t]+1)?[ \t]*)?(?:;|&&|\n)\s*)?(?:ff-pr[ \t]+(?:push|status|merge)|git[ \t]+(?:-C[ \t]+${QUOTED_DIR}[ \t]+)?push)((?:[ \t]+${ARGUMENT})*)[ \t]*(?:2>&1[ \t]*)?(?:\|[ \t]*tail[ \t]+-(?:n[ \t]*)?\d+[ \t]*)?;?\s*$`,
);
/** An option that names another repository or runs a program. */
const ELSEWHERE = /(?:^|[ \t])['"]?-(?:[a-z]*[CR]|c|-(?:git-dir|work-tree|repo|exec|receive-pack))/;

/** w11653: whether a command whose slot line failed runs on in the folder it started in: the line and one exact form after it, nothing else. */
function staysOut(s: string, line: Statement): boolean {
  const m = s.slice(0, line.start).trim() ? null : REST.exec(s.slice(line.end));
  return !!m && !ELSEWHERE.test(m[1]);
}

/**
 * The readings of a Bash command that enters an ffu slot by the taught line, for the repo guard to judge each: the failed
 * line's first, then one per slot. Undefined when the command has no such line, or it cannot be read for certain (more than
 * one line, FFU_DIR changed by the command, a slot that is not known). `outside`: the shell starts in no repository.
 */
export function ffuSlotReadings(command: string, slots: ((verb: 'where' | 'take') => string[]) | undefined, env: Record<string, string | undefined> = {}, outside: () => boolean = () => false): string[] | undefined {
  if (!slots || !/\bffu-slot\b/.test(command)) return undefined;
  const s = command.replace(/\r\n/g, '\n');
  // FFU_DIR only ever read.
  if (/FFU_DIR/i.test(s.replace(REQUIRED, (m, name: string) => (name === 'FFU_DIR' ? '' : m)).replace(/\$FFU_DIR\b|\$\{FFU_DIR\}/g, ''))) return undefined;
  const list = statements(s);
  const at = list.findIndex((st) => SLOT_LINE.test(s.slice(st.start, st.end)));
  if (at < 0) return undefined;
  const line = list[at];
  // In a pipeline or the background the eval changes another shell, not this one.
  if (line.after === undefined || line.after === '|' || line.after === '&' || line.before === '|') return undefined;
  if (TAMPERED_ENV.test(s.slice(0, line.start))) return undefined;
  if (list.some((st, i) => i !== at && TAMPERS.test(s.slice(st.start, st.end)))) return undefined;
  // Another `ffu-slot` run before the line may change which slot it names: any may be, as for `take`.
  const verb = /\bffu-slot\b/.test(s.slice(0, line.start)) ? 'take' : (SLOT_LINE.exec(s.slice(line.start, line.end))![1] as 'where' | 'take');
  const dirs = slots(verb).map((d) => d.replace(/\\/g, '/'));
  if (!dirs.length || dirs.some((d) => !/^(?:[a-z]:)?\/[\w./+@-]+$/i.test(d))) return undefined;
  const known = Object.entries(env).some(([k, v]) => k.toLowerCase() === 'ffu_dir' && v);
  const failed = known ? `${s.slice(0, line.start)}:${s.slice(line.end)}` : withoutStopped(s, list, at + 1, line);
  const slotReadings = dirs.map((d) => `${s.slice(0, line.start)}FFU_DIR='${d}' && cd '${d}'${s.slice(line.end)}`);
  const pointed = Object.entries(env).some(([k, v]) => /^(?:GIT_(?:DIR|WORK_TREE|COMMON_DIR)|GH_REPO)$/i.test(k) && v);
  return !known && !pointed && staysOut(s, line) && outside() ? slotReadings : [failed, ...slotReadings];
}
