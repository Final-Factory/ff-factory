// w11784: whether the kill words of a command end nothing but what the command itself started. server/guard.ts refuses a
// command that has a kill word and a word like `node` or `unity` anywhere; that also hit searches (`grep kill node.ts`),
// `kill -0` and a shell's own job. This reads a small, strict part of the shell's grammar and only takes that refusal
// away when every kill word stands in a simple command it knows to be safe. Whatever it cannot read keeps the refusal.

/** Whether a word that ends processes is in `text`. Quotes and brackets split words too, so `"$(pkill -f node)"` is seen (w2503). */
export const hasKillWord = (text: string) =>
  text.toLowerCase().split(/[\s|;&()`"']+/).some((w) => ['taskkill', 'taskkill.exe', 'stop-process', 'kill', 'pkill', 'killall', 'spps'].includes(w));

interface Word {
  text: string;
  /** Any part of it was quoted or escaped. */
  quoted: boolean;
  /** The whole word is one double-quoted string. */
  whole: boolean;
}

/** One simple command: its words, where it stands in the text, and the operator after it. */
interface Segment {
  words: Word[];
  start: number;
  end: number;
  after: string;
  /** It writes nowhere but /dev/null and the shell's own outputs. */
  quiet: boolean;
  /** Inside `( )`, or what follows its `)`. */
  subshell: boolean;
  /** What follows a `)`: only its redirections and the operator. */
  closes: boolean;
}

/** The variables that are read. `${x:=...}`, `${x@P}` and `$(...)` are not. */
const BASH_VARIABLE = /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}|[!$?#@*\d-])/;
const PS_VARIABLE = /^\$(?:env:)?[A-Za-z_]\w*/i;

/** The simple commands of `text`, or undefined when it holds anything outside the grammar. */
function segments(text: string, ps: boolean): Segment[] | undefined {
  // PowerShell takes typographic quotes and dashes for plain ones, and `--%` ends its quoting.
  if (ps && /[\u2013-\u2015\u2018-\u201e]|--%/.test(text)) return undefined;
  const variables = ps ? PS_VARIABLE : BASH_VARIABLE;
  const out: Segment[] = [];
  let words: Word[] = [];
  let word: Word | undefined;
  let redirect: string | undefined;
  let start = 0;
  let quiet = true;
  let closes = false;
  let depth = 0;
  let i = 0;
  const endWord = () => {
    if (!word) return true;
    if (redirect !== undefined) {
      if (redirect !== '<' && !(ps ? /^(?:\$null|\d)$/i : /^(?:\/dev\/null|\d|-)$/).test(word.text)) quiet = false;
      redirect = undefined;
    } else if (closes) return false;
    else words.push(word);
    word = undefined;
    return true;
  };
  const endSegment = (after: string, length: number) => {
    if (!endWord() || redirect !== undefined) return false;
    if (words.length || closes || !quiet) out.push({ words, start, end: i, after, quiet, subshell: depth > 0 || closes, closes });
    else if (/^[|&]/.test(after)) return false; // an operator with no command before it
    words = [];
    quiet = true;
    closes = false;
    i += length;
    start = i;
    return true;
  };
  while (i < text.length) {
    const c = text[i];
    const rest = text.slice(i, i + 300);
    if (c === '`') return undefined;
    if (c === "'" || c === '"') {
      const first = !word;
      word ??= { text: '', quoted: true, whole: false };
      word.quoted = true;
      let j = i + 1;
      for (; j < text.length && text[j] !== c; j++) {
        if (c === '"') {
          if (text[j] === '`') return undefined;
          if (text[j] === '\\' && !ps && j + 1 < text.length) word.text += text[j++];
          else if (/^\$[({\w[]/.test(text.slice(j, j + 2)) && !variables.test(text.slice(j, j + 300))) return undefined;
        }
        word.text += text[j];
      }
      if (j >= text.length) return undefined;
      i = j + 1;
      word.whole = first && c === '"' && (i >= text.length || /[\s;&|<>()]/.test(text[i]));
      continue;
    }
    if (c === '\\' && !ps) {
      if (i + 1 >= text.length || text[i + 1] === '\n') return undefined; // a joined line
      word ??= { text: '', quoted: true, whole: false };
      word.quoted = true;
      word.text += text[i + 1];
      i += 2;
      continue;
    }
    if (c === '$') {
      const v = variables.exec(rest)?.[0];
      if (!v) return undefined;
      word ??= { text: '', quoted: false, whole: false };
      word.text += v;
      i += v.length;
      continue;
    }
    if ((c === '#' && !word) || (ps && /[(){}@]/.test(c))) return undefined;
    const redir = /^(?:&>>?|>>|>&|>\||<&|>|<)/.exec(rest)?.[0];
    if (redir) {
      if (/^<<|^[<>]\(/.test(rest) || (ps && redir.startsWith('&'))) return undefined;
      // `2>`: the digit belongs to the redirection.
      if (word && !word.quoted && redirect === undefined && /^(?:\d|\*)$/.test(word.text)) word = undefined;
      if (!endWord() || redirect !== undefined) return undefined;
      redirect = redir.startsWith('<') ? '<' : '>';
      i += redir.length;
      continue;
    }
    if (c === '(') {
      if (word || words.length || closes) return undefined; // a function, an array, a glob
      if (!endSegment('(', 1)) return undefined;
      depth++;
      continue;
    }
    if (c === ')') {
      if (!endSegment(')', 1) || --depth < 0) return undefined;
      closes = true;
      continue;
    }
    const op = /^(?:&&|\|\||\|&|;;|[;|&\n])/.exec(rest)?.[0];
    if (op) {
      if ((ps && op === '&') || !endSegment(op === '|&' ? '|' : op, op.length)) return undefined;
      continue;
    }
    if (/\s/.test(c)) {
      if (!endWord()) return undefined;
      i++;
      continue;
    }
    word ??= { text: '', quoted: false, whole: false };
    word.text += c;
    i++;
  }
  return endSegment('', 0) && depth === 0 ? out : undefined;
}

/** Words that stand before a command without changing what it is. */
const LEADS = new Set(['!', 'if', 'then', 'else', 'elif', 'while', 'until', 'do']);
const OPENS = new Set(['if', 'while', 'until', 'for', 'case', 'select', '{']);
const CLOSES = new Set(['fi', 'done', 'esac', '}']);
/** Commands that change what a later word means, run text, or send the output of all that follows elsewhere. */
const REWRITES = new Set(['eval', 'source', 'exec', 'alias', 'function', 'trap', 'coproc', 'enable', 'set-alias', 'sal', 'new-alias', 'nal', 'iex', 'invoke-expression']);

const commandOf = (s: Segment): Word[] => {
  let k = 0;
  while (k < s.words.length && !s.words[k].quoted && LEADS.has(s.words[k].text)) k++;
  return s.words.slice(k);
};

/** `grep`, `rg`, `git grep`, `Select-String`: they print what they find, unless told to run a program on it. */
function searches(s: Segment, ps: boolean): boolean {
  let w = commandOf(s).map((x) => x.text);
  while (!ps && /^(?:LC_ALL|LANG)=[\w.-]*$/.test(w[0] ?? '')) w = w.slice(1);
  const name = (ps ? w[0]?.toLowerCase() : w[0]) ?? '';
  if (!s.quiet) return false;
  if (name === 'git') return w[1] === 'grep' && !w.some((x) => /^--op|^-[A-Za-z]*O/.test(x));
  if (name === 'rg') return !w.some((x) => /^--(?:pre|hostname-bin)/.test(x));
  return /^[ef]?grep$/.test(name) || (ps && /^(?:select-string|sls)$/.test(name));
}

/** A filter that only shows what it reads. */
function shows(s: Segment, ps: boolean): boolean {
  const [head = '', ...args] = s.words.map((x) => x.text);
  if (!s.quiet) return false;
  if (/^(?:head|tail|cut|wc|cat)$/.test(head)) return args.every((a) => /^-|^\d+$|^.$/.test(a));
  if (head === 'uniq') return args.every((a) => /^-./.test(a));
  if (head === 'sort') return args.every((a) => /^-[bdfghiMnrRsuVk\d,.]+$|^\d+$/.test(a));
  if (head === 'sed') return args.length === 2 && args[0] === '-n' && /^\d+(?:,(?:\d+|\$))?p$/.test(args[1]);
  return ps && /^select(?:-object)?$/i.test(head) && args.every((a) => /^-(?:first|last|skip)$|^\d+$/i.test(a));
}

/** Whether the command changes how the rest of the text runs. */
const rewrites = (s: Segment) => {
  const w = s.words.map((x) => x.text.toLowerCase());
  const head = w.findIndex((x) => !LEADS.has(x) && !OPENS.has(x) && !/^(?:command|builtin|\w+=.*)$/.test(x));
  return w[head] === '.' || w.some((x) => REWRITES.has(x) || /^path\+?=/.test(x));
};

/** The name of a word that is one variable. */
const variable = (w: Word) => /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(w.text)?.slice(1).find(Boolean);

/** Whether every kill word in `text` is only searched for, only asks (`kill -0`), or ends a job this same command started. */
export function killsOnlyItsOwn(text: string, ps = false): boolean {
  const all = segments(text, ps);
  if (!all) return false;
  /** How deep each command stands in `if`, `for`, `{` and the like. */
  const nested: number[] = [];
  let level = 0;
  for (const s of all) {
    if (!searches(s, ps) && rewrites(s)) return false;
    const heads = s.words.map((w) => (w.quoted ? '' : w.text));
    const closer = s.closes || CLOSES.has(heads[0]);
    // What a block or a subshell prints, handed on to a pipe or a file.
    if (closer && (s.after === '|' || !s.quiet)) return false;
    if (CLOSES.has(heads[0])) level--;
    for (const w of heads) {
      if (OPENS.has(w)) level++;
      else if (!LEADS.has(w)) break;
    }
    nested.push(level);
  }

  /** How often `name` stands in the text other than as `$name`: every place that could give it a value (`read -rP` too). */
  const mentions = (name: string) => (text.match(new RegExp(String.raw`(?:(?<![A-Za-z0-9_$]|\$\{)|(?<=-\w+))${name}(?!\w)`, 'g')) ?? []).length;
  /** The commands that are nothing but `name=<value>`. */
  const assigned = (name: string, value: RegExp) =>
    all.flatMap(({ words: w }, k) => (w.length === 1 && w[0].text.startsWith(`${name}=`) && value.test(w[0].text.slice(name.length + 1)) ? [k] : []));
  /** A job of this shell, started by a simple command outside any block. */
  const isJob = (k: number) => {
    const s = all[k];
    return !!s && s.after === '&' && !s.subshell && nested[k] === 0 && s.words.length > 0 && !CLOSES.has(s.words[0].text);
  };

  const asks = (w: Word[]): boolean => {
    const at = w[1]?.text === '-0' ? 2 : /^-[sn]$/.test(w[1]?.text ?? '') && w[2]?.text === '0' ? 3 : 0;
    const targets = w.slice(at);
    if (!at || !targets.length) return false;
    return targets.every((t) => {
      if (/^(?:\d+|%\d+|\$[!$])$/.test(t.text)) return true;
      const name = variable(t);
      if (!name) return false;
      // Unquoted, a value such as `-s KILL 1` would be words of its own, and a later -s wins over -0.
      if (t.whole && targets.length === 1) return true;
      const known = assigned(name, /^(?:\d+|\$[!$])$/).length;
      return known > 0 && known === mentions(name);
    });
  };

  const endsOwnJob = (k: number, w: Word[]): boolean => {
    // In a subshell, or with anything put in the background from here on, it may run long after the job ended and its
    // process id was given to another program. After `wait` the same holds for an id, not for `%1`, which the shell checks.
    if (all[k].subshell || all.slice(k).some((s) => s.after === '&')) return false;
    const before = all.slice(0, k);
    const waited = before.some((s) => s.words.some((x) => x.text === 'wait'));
    const jobs = before.filter((_, j) => isJob(j)).length;
    const at = /^-(?:\d+|[A-Z]+\d?)$/.test(w[1]?.text ?? '') ? 2 : w[1]?.text === '-s' && /^[A-Z]+\d?$/.test(w[2]?.text ?? '') ? 3 : 1;
    const targets = w.slice(at);
    return targets.length > 0 && targets.every((t) => {
      const n = /^%(\d+)$/.exec(t.text)?.[1];
      if (n) return Number(n) >= 1 && Number(n) <= jobs;
      if (waited) return false;
      if (t.text === '$!') return jobs > 0;
      const name = variable(t);
      const [set, ...more] = name ? assigned(name, /^\$!$/) : [];
      return set !== undefined && !more.length && mentions(name!) === 1 && set < k && nested[set] === 0 && isJob(set - 1);
    });
  };

  const safe = (k: number): boolean => {
    const s = all[k];
    if (searches(s, ps)) {
      for (let j = k; all[j].after === '|'; j++) if (!all[j + 1] || !(searches(all[j + 1], ps) || shows(all[j + 1], ps))) return false;
      return true;
    }
    if (ps || !s.quiet) return false;
    const w = commandOf(s);
    if (w[0]?.text === 'kill') return asks(w) || endsOwnJob(k, w);
    // The children of this very shell, in one exact form: `pkill -P $$ [name]`.
    return !w.some((x) => x.quoted) && /^pkill (?:-(?:\d+|[A-Z]+\d?) )?-P \$\$(?: [A-Za-z][\w.-]*)?$/.test(w.map((x) => x.text).join(' '));
  };

  let left = '';
  let from = 0;
  for (const [k, s] of all.entries()) {
    if (!safe(k)) continue;
    left += `${text.slice(from, s.start)} `;
    from = s.end;
  }
  return !hasKillWord(left + text.slice(from));
}
