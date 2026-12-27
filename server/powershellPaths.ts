/**
 * w11588: how the repo guard (w8934, server/guard.ts ownerOnlyStrict) reads a PowerShell command. In PowerShell a
 * backslash is a character, a backtick escapes, a drive letter makes a path absolute and `$env:NAME` is the environment.
 *
 * The guard's strict reading drops quotes and backslashes, so `cd V:\x\ffu` named no folder and was refused.
 * powershellReadable writes the paths of plain `cd <path>` and `git -C <path>` with forward slashes, which that reading
 * keeps. It is all or nothing: a command with any move, string or block it is not sure about comes back as it was, so the
 * guard goes on refusing what it cannot read.
 */
import path from 'node:path';

export type ShellEnv = Record<string, string | undefined>;

/** Flags whose value is text for a person (a PR title or body, a commit message), never a command (w2503). */
export const TEXT_FLAG = String.raw`--title|--body|--message|--subject|--notes|--summary|-m|-t|-b`;

// PowerShell ends a string at a curly quote as at a straight one, and never escapes with a backslash (`" and "" do).
const PS_TEXT_ARG = new RegExp(
  String.raw`(^|\s)(${TEXT_FLAG})(=|\s+)("(?:[^"\u201c-\u201e\x60]|""|\x60[\s\S])*"(?!")|'(?:[^'\u2018-\u201b]|'')*'(?!')|@'[ \t]*\r?\n(?:(?!'@)[^\n]*\n)*'@)`,
  'g',
);

/** guard.ts withoutTextArgs by PowerShell's string rules. A double-quoted value that runs a command, or has a backtick, stays. */
export const powershellWithoutText = (cmd: string): string =>
  cmd.replace(PS_TEXT_ARG, (m, lead: string, flag: string, sep: string, val: string) => (val.startsWith('"') && /\$\(|`/.test(val) ? m : `${lead}${flag}${sep}""`));

/** The command without its text arguments, quotes and backticks, so `c'd'` and a backtick inside `cd` read as cd. */
const bare = (cmd: string) => powershellWithoutText(cmd).replace(/['"`\u2018-\u201e]/g, '');

/**
 * The session's environment as the command leaves it: a variable the command sets is one the guard does not know. GH_REPO
 * and GIT_* it sets become an unreadable value, so what they aim is refused.
 */
export function powershellEnv(cmd: string, env: ShellEnv | undefined): ShellEnv {
  const out: ShellEnv = { ...env };
  const text = bare(cmd);
  const set = new Set([...text.matchAll(/\$\{?env:(\w+)\}?[)\s]*(?:,|\+\+|--(?!\w)|(?:\?\?|[-+*/%])?=|in\b)/gi)].map((m) => m[1].toUpperCase()));
  // The environment by its provider or by .NET: which name it sets is not read, so none is known.
  const all = /(?<!\$|\$\{)env:|environment|sessionstate/i.test(text);
  for (const k of Object.keys(out)) if ((all && !/^(?:GH|GIT)_/i.test(k)) || set.has(k.toUpperCase())) delete out[k];
  if (all) for (const m of text.matchAll(/\b(?:GH_REPO|GIT_\w+)\b/gi)) set.add(m[0].toUpperCase());
  for (const k of set) {
    if (!/^(?:GH_REPO|GIT_\w+)$/.test(k)) continue;
    // `$env:GH_REPO = 'owner/repo'`, named once, is read as written.
    const uses = [...text.matchAll(new RegExp(String.raw`\$\{?env:${k}\}?([^\n;]*)`, 'gi'))];
    const literal = k === 'GH_REPO' && !all && uses.length === 1 ? /^\s*=\s*([\w.-]+\/[\w.-]+)\s*$/.exec(uses[0][1])?.[1] : undefined;
    out[k] = literal ?? `$env:${k}`;
  }
  return out;
}

/** `p` with a leading ~ and its $env:NAME filled in, or undefined. A plain $NAME is the script's own variable, not the environment's. */
export function powershellExpand(p: string, env: ShellEnv | undefined): string | undefined {
  if (!/[$~%`]/.test(p)) return p;
  if (/[`%]|\$\(/.test(p)) return undefined;
  const get = (name: string) => env?.[Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase()) ?? ''] || undefined;
  let bad = false;
  const val = (v: string | undefined) => v ?? ((bad = true), '');
  const home = () => val(get('USERPROFILE') ?? get('HOME'));
  const q = p
    .replace(/^~(?=[\\/]|$)/, home)
    .replace(/\$\{env:(\w+)\}|\$env:(\w+)|\$HOME\b/gi, (_m, a?: string, b?: string) => (a || b ? val(get((a || b)!)) : home()));
  return bad || /\$|^~/.test(q) ? undefined : q;
}

/** Where a PowerShell path lands from `base`: `/x` is on base's drive (never Git Bash's /c/x -> c:/x); a UNC path or `V:x` is not followed. */
export function powershellDir(base: string | undefined, p: string | undefined, env: ShellEnv | undefined): string | undefined {
  const e = p && !p.startsWith('-') ? powershellExpand(p, env) : undefined;
  if (!e || /^[\\/]{2}/.test(e)) return undefined;
  if (/^[a-zA-Z]:[\\/]/.test(e)) return e;
  if (e.includes(':')) return undefined;
  // pwsh on macOS or Linux.
  if (base?.startsWith('/')) return e.startsWith('/') ? e : path.posix.join(base, e);
  const drive = /^[a-zA-Z]:/.exec(base ?? '')?.[0];
  if (/^[\\/]/.test(e)) return drive ? drive + e : undefined;
  return base ? path.win32.join(base, e) : undefined;
}

/** A path the reader is sure of, with forward slashes: drive-absolute or relative, of plain characters. */
function plainPath(token: string, env: ShellEnv): string | undefined {
  const quote = /^['"]/.exec(token)?.[0] ?? '';
  const p = quote ? token.slice(1, -1) : token;
  const variable = quote !== "'" && /^(?:\$\{env:\w+\}|\$env:\w+)(?=[\\/]|$)/i.test(p);
  const q = variable || /^~(?=[\\/]|$)/.test(p) ? powershellExpand(p, env) : p;
  if (q === undefined || !/^(?:[a-zA-Z]:[\\/])?[\w.~\\/+-]+$/.test(q) || /^[-+\\/~]/.test(q)) return undefined;
  return q.replace(/\\/g, '/');
}

const PATH_TOKEN = String.raw`("[^"\n]*"|'[^'\n]*'|[^\s;'"&|(),<>]+)`;
const CD = new RegExp(String.raw`(?:cd|chdir|sl|set-location|push-location|pushd)[ \t]+(?:-(?:path|literalpath)[ \t]+)?${PATH_TOKEN}(?=[ \t]*(?:;|\r?\n|&&|$))`, 'iy');
const GIT_C = /git(?:\.exe)?(?:[ \t]+-C[ \t]+(?:"[^"\n]*"|'[^'\n]*'|[^\s;'"&|(),<>]+))+(?=[ \t])/y;
const GIT_C_PATH = new RegExp(String.raw`([ \t]-C[ \t]+)${PATH_TOKEN}`, 'g');
const MOVES = /\b(?:cd|chdir|sl|set-location|push-location|pushd|popd|pop-location)\b/gi;
/** What can give `cd` another meaning, move the folder unseen, or hand the text to another shell. */
const UNSURE =
  /--%|\b(?:set-alias|new-alias|sal|nal|function|filter|new-psdrive|ndr|mount|subst|invoke-expression|iex)\b|alias:|setlocation|currentdirectory|sessionstate|(?<![\w.-])(?:bash|sh|zsh|dash|ksh|wsl|busybox|eval)(?:\.exe)?(?![\w.-])|\brebase\b[^\n;]*\s(?:-x|--exec)|\bsubmodule\s+foreach\b/i;

/** `$r = gh ...` runs gh: read without the assignment, so every rule judges the command. */
const withoutAssignment = (cmd: string) => cmd.replace(/(^|[;\n{(|])([ \t]*)\$\w+[ \t]*=[ \t]*(?=(?:git|gh|ff-pr)(?:\.exe)?[ \t])/gi, '$1$2');

/** The command with its plain `cd` and `git -C` paths written with forward slashes, or with its paths as they were when any part is unsure. */
export const powershellReadable = (command: string, env: ShellEnv): string => withoutAssignment(readablePaths(command, env) ?? command);

function readablePaths(cmd: string, env: ShellEnv): string | undefined {
  const text = bare(cmd);
  // A lone CR ends a line in PowerShell and a curly quote is a quote: a command with either is left as it was.
  if (UNSURE.test(text) || /\r(?!\n)|[\u2018-\u201e]/.test(cmd)) return undefined;
  const moves = text.match(MOVES)?.length ?? 0;
  let read = 0;
  let out = '';
  let depth = 0;
  // At the first word of a statement that always runs: the start, after `;`, or after a line that ended a statement.
  let start = true;
  // The last character of code, for whether a line goes on.
  let last = '';
  let i = 0;
  const take = (n: number) => {
    out += cmd.slice(i, i + n);
    i += n;
  };
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === '\n') {
      // The line goes on after an operator, a comma, a pipe or an open bracket.
      start = depth === 0 && /^[\w;})'"\\]?$/.test(last);
      take(1);
    } else if (/\s/.test(c)) take(1);
    else if (c === '`') {
      const lineEnd = /^`\r?\n/.exec(cmd.slice(i, i + 3))?.[0].length;
      if (!lineEnd && /\w/.test(cmd[i + 1] ?? '')) return undefined;
      start = false;
      last = '`';
      take(lineEnd ?? 2);
    } else if (cmd.startsWith('<#', i)) {
      const end = cmd.indexOf('#>', i + 2);
      if (end < 0) return undefined;
      start = false;
      take(end + 2 - i);
    } else if (c === '#') {
      if (i > 0 && !/[\s;{}()]/.test(cmd[i - 1])) return undefined;
      const end = cmd.indexOf('\n', i);
      take((end < 0 ? cmd.length : end) - i);
    } else if (/^@['"][ \t]*\r?\n/.test(cmd.slice(i, i + 80))) {
      const body = cmd.indexOf('\n', i);
      const end = cmd.indexOf(`\n${cmd[i + 1]}@`, body);
      if (end < 0 || (cmd[i + 1] === '"' && cmd.slice(body, end).includes('$('))) return undefined;
      start = false;
      last = '"';
      take(end + 3 - i);
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < cmd.length; j++) {
        if (c === '"' && cmd[j] === '`') j++;
        else if (c === '"' && cmd.startsWith('$(', j)) return undefined;
        else if (cmd[j] === c) {
          if (cmd[j + 1] !== c) break;
          j++;
        }
      }
      if (j >= cmd.length) return undefined;
      start = false;
      last = c;
      take(j + 1 - i);
    } else if (c === ';') {
      start = depth === 0;
      last = c;
      take(1);
    } else if ('({['.includes(c)) {
      depth++;
      start = false;
      last = c;
      take(1);
    } else if (')}]'.includes(c)) {
      if (--depth < 0) return undefined;
      start = false;
      last = c;
      take(1);
    } else if (cmd.startsWith('&&', i)) {
      start = false;
      last = c;
      take(2);
    } else if (c === '&' && last !== '>') {
      return undefined; // the call operator, or a background job
    } else if (c === '.' && (start || /[{(|=]/.test(last)) && /[\s$('"]/.test(cmd[i + 1] ?? ' ')) {
      return undefined; // dot sourcing
    } else {
      CD.lastIndex = i;
      GIT_C.lastIndex = i;
      const cd = start ? CD.exec(cmd) : null;
      const to = cd ? plainPath(cd[1], env) : undefined;
      const git = !cd && !/[\w.\\/$:-]/.test(cmd[i - 1] ?? ' ') ? GIT_C.exec(cmd) : null;
      if (cd && to) {
        out += `cd ${to}`;
        i += cd[0].length;
        last = 'w';
        read++;
      } else if (git) {
        out += git[0].replace(GIT_C_PATH, (m, flag: string, p: string) => {
          const at = plainPath(p, env);
          return at ? flag + at : m;
        });
        i += git[0].length;
        last = 'w';
      } else {
        // The rest of the word, `$env:NAME` and `${env:NAME}` included.
        const word = /^(?:\$\{[\w:]+\}|[\w$:\\/.%~+*=!?@^-])[\w$:\\/%~+*=!?@^.-]*/.exec(cmd.slice(i))?.[0] ?? c;
        take(word.length);
        last = word === '.' || word === '..' ? 'w' : word.at(-1)!; // `git add .` ends its line
      }
      start = false;
    }
  }
  return depth === 0 && read === moves ? out : undefined;
}
