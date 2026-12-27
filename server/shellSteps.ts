// w11665: a shell command read word by word, as the shell itself takes it apart. server/guard.ts judges a command as written
// first (its text split at separators and spaces) and then these steps, and either refuses: the text reading sees words
// the shell never splits (a folder with a space, a header, a title), and does not see a line the shell joins to the next.

import { TEXT_FLAG } from './powershellPaths.ts';

/** One simple command (`words`), or the start or end of a subshell, whose folder and variables do not outlive it. */
export interface ShellStep {
  words: string[];
  /** The words with a variable, a splat or a command's output outside quotes: the shell may make several words of each. */
  bare: Set<string>;
  scope?: 'open' | 'close';
  /** The words are an array's values: nothing runs them. */
  data?: boolean;
}

/** What stands in a word for the output of a command in it; that command is a step of its own, before the word's. */
export const OUTPUT = '$(…)';
/** What stands for the words xargs or parallel reads from its input. */
export const FROM_INPUT = '${xargs-input}';

const SHELLS = /^(?:bash|sh|zsh|dash|ksh)$/;
const POWERSHELLS = /^(?:powershell|pwsh)$/;
const TEXT_WORD = new RegExp(`^(?:${TEXT_FLAG})$`);
const TEXT_WORD_EQUALS = new RegExp(`^((?:${TEXT_FLAG})=)`);
const TOPLEVEL = /^\s*git\s+rev-parse\s+--show-toplevel\s*$/;
const MAX_DEPTH = 12;

/** The text does not parse: an open quote, or nesting deeper than anything a worker writes. */
class Unread extends Error {}

const programOf = (w: string) => w.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');

/** The steps `command` runs, in order, or undefined when its text does not parse. */
export function shellSteps(command: string, shell: 'Bash' | 'PowerShell' = 'Bash'): ShellStep[] | undefined {
  try {
    return shell === 'PowerShell' ? new PowerShellReader(command, 0).read() : new BashReader(command, 0).read();
  } catch (e) {
    if (e instanceof Unread) return undefined;
    throw e;
  }
}

abstract class Reader {
  protected i = 0;
  protected readonly out: ShellStep[] = [];
  protected words: string[] = [];
  protected bare = new Set<string>();
  private quotedWords: boolean[] = [];
  protected word = '';
  protected has = false;
  protected quoted = false;
  protected bareWord = false;
  protected readonly s: string;
  protected readonly depth: number;

  constructor(s: string, depth: number) {
    if (depth > MAX_DEPTH) throw new Unread();
    this.s = s;
    this.depth = depth;
  }

  protected add(text: string): void {
    this.word += text;
    this.has = true;
  }

  protected endWord(): void {
    if (this.has) {
      this.words.push(this.word);
      this.quotedWords.push(this.quoted);
      if (this.bareWord) this.bare.add(this.word);
    }
    this.word = '';
    this.has = this.quoted = this.bareWord = false;
  }

  protected endCommand(data = false): void {
    this.endWord();
    const { words, bare, quotedWords } = this;
    this.words = [];
    this.bare = new Set();
    this.quotedWords = [];
    if (!words.length) return;
    if (data) {
      this.out.push({ words, bare, data });
      return;
    }
    const inner = this.nestedShell(fromInput({ words: [...words], bare: new Set(bare) }).words);
    // The text a person reads (a title, a message) is not judged, as in guard.ts withoutTextArgs.
    for (let k = 0; k < words.length; k++) {
      if (words[k].includes(OUTPUT)) continue;
      if (k > 0 && quotedWords[k] && TEXT_WORD.test(words[k - 1])) words[k] = '';
      else if (quotedWords[k]) words[k] = words[k].replace(new RegExp(`${TEXT_WORD_EQUALS.source}[\\s\\S]*$`), '$1');
    }
    this.push(fromInput({ words, bare }));
    this.out.push(...inner);
  }

  protected push(step: ShellStep): void {
    this.out.push(step);
  }

  /** The steps of a command given to another shell as text: `bash -c "…"`, `eval "…"`, `pwsh -Command "…"`, `cmd /c …`. */
  private nestedShell(words: string[]): ShellStep[] {
    const at = words.findIndex((w) => SHELLS.test(programOf(w)) || POWERSHELLS.test(programOf(w)) || /^(?:eval|cmd|iex|invoke-expression)$/.test(programOf(w)));
    if (at < 0) return [];
    const name = programOf(words[at]);
    const rest = words.slice(at + 1);
    let text: string | undefined;
    let shell: 'Bash' | 'PowerShell' = 'Bash';
    if (SHELLS.test(name)) {
      const flag = rest.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w));
      if (flag >= 0 && rest.slice(0, flag).every((w) => /^[-+]/.test(w) || /^\w+$/.test(w))) text = rest.slice(flag + 1).find((w) => !/^[-+]\w/.test(w));
    } else if (POWERSHELLS.test(name)) {
      const flag = rest.findIndex((w) => /^[-/]c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(w));
      if (flag >= 0) text = rest.slice(flag + 1).join(' ');
      shell = 'PowerShell';
    } else if (name === 'eval') text = rest.join(' ');
    else if (name === 'cmd') {
      const flag = rest.findIndex((w) => /^\/{1,2}[ck]$/i.test(w));
      if (flag >= 0) text = rest.slice(flag + 1).join(' ');
    } else {
      text = rest.filter((w) => !/^-command$/i.test(w)).join(' ');
      shell = 'PowerShell';
    }
    if (!text?.trim() || text === OUTPUT) return [];
    const steps = this.sub(text, shell);
    return name === 'eval' || name === 'iex' || name === 'invoke-expression' ? steps : [mark('open'), ...steps, mark('close')];
  }

  private sub(text: string, shell: 'Bash' | 'PowerShell'): ShellStep[] {
    try {
      return shell === 'PowerShell' ? new PowerShellReader(text, this.depth + 1).read() : new BashReader(text, this.depth + 1).read();
    } catch (e) {
      if (e instanceof Unread) return []; // the text reading still judges it
      throw e;
    }
  }
}

const mark = (scope: 'open' | 'close'): ShellStep => ({ words: [], bare: new Set(), scope });

/** xargs' and parallel's options that take the next word. */
const XARGS_VALUED = /^(?:-[adEeLlnPsSRjN]|--(?:arg-file|delimiter|eof|max-lines|max-args|max-procs|max-chars|process-slot-var|jobs|colsep))$/;

/** The step with FROM_INPUT where xargs or parallel puts the words it reads: in its placeholder's place, or at the end. */
function fromInput(step: ShellStep): ShellStep {
  const { words, bare } = step;
  const at = words.findIndex((w) => /^g?(?:xargs|parallel)$/.test(programOf(w)));
  if (at < 0) return step;
  let holder = programOf(words[at]) === 'parallel' ? '{}' : undefined;
  let k = at + 1;
  for (; k < words.length && words[k].startsWith('-'); k++) {
    const w = words[k];
    const given = /^(?:-I|-J|--replace=)(.+)$/.exec(w)?.[1] ?? /^-i(.+)$/.exec(w)?.[1];
    if (given) holder = given;
    else if (w === '-I' || w === '-J') holder = words[++k];
    else if (w === '-i' || w === '--replace') holder = '{}';
    else if (XARGS_VALUED.test(w)) k++;
  }
  const command = words.slice(k);
  if (!command.length) return step;
  const placed = holder !== undefined && command.some((w) => w.includes(holder!));
  const filled = placed ? command.map((w) => w.split(holder!).join(FROM_INPUT)) : command;
  if (!placed && (holder === undefined || programOf(words[at]) === 'parallel')) {
    filled.push(FROM_INPUT);
    bare.add(FROM_INPUT);
  }
  return { words: [...words.slice(0, k), ...filled], bare };
}

const ANSI: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };

class BashReader extends Reader {
  private heredocs: { delim: string; quoted: boolean; tabs: boolean; shell: boolean }[] = [];

  read(): ShellStep[] {
    this.list(undefined);
    return this.out;
  }

  /** Reads commands up to an unquoted `end` (or the text's end when undefined). */
  private list(end: ')' | undefined, data = false): void {
    const { s } = this;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === '\\') {
        const nl = /^\\\r?\n/.exec(s.slice(this.i, this.i + 3));
        if (nl) this.i += nl[0].length;
        else {
          this.add(s[this.i + 1] ?? '');
          this.i += 2;
        }
      } else if (c === '\n') {
        if (data) this.endWord();
        else this.endCommand();
        this.i++;
        this.bodies();
      } else if (c === ' ' || c === '\t' || c === '\r') {
        this.endWord();
        this.i++;
      } else if (c === '#' && !this.has) {
        while (this.i < s.length && s[this.i] !== '\n') this.i++;
      } else if (c === "'") this.single();
      else if (c === '"') this.double();
      else if (c === '$' || c === '`') this.dollar(false);
      else if (c === ';' || c === '|' || (c === '&' && s[this.i + 1] !== '>')) {
        this.endCommand();
        this.i++;
      } else if (c === '<' || c === '>' || c === '&') this.redirect();
      else if (c === ')') {
        if (end) {
          this.endCommand(data);
          this.i++;
          return;
        }
        this.endCommand();
        this.i++;
      } else if (c === '(') {
        this.i++;
        if (this.has && this.word.endsWith('=')) {
          this.inner(')', true);
          this.add(OUTPUT);
        } else {
          this.endCommand();
          this.inner(')');
        }
      } else {
        this.add(c);
        this.i++;
      }
    }
    if (end) throw new Unread();
    this.endCommand();
  }

  /** A nested list as steps of its own, before the command it stands in. Starts past its opening bracket. */
  private inner(end: ')', data = false): void {
    const r = new BashReader(this.s, this.depth + 1);
    r.i = this.i;
    r.list(end, data);
    this.i = r.i;
    this.out.push(mark('open'), ...r.out, mark('close'));
  }

  private single(): void {
    const e = this.s.indexOf("'", this.i + 1);
    if (e < 0) throw new Unread();
    this.quoted = true;
    this.add(this.s.slice(this.i + 1, e));
    this.i = e + 1;
  }

  private double(): void {
    const { s } = this;
    this.i++;
    this.quoted = true;
    this.add('');
    for (;;) {
      if (this.i >= s.length) throw new Unread();
      const c = s[this.i];
      if (c === '"') {
        this.i++;
        return;
      }
      if (c === '\\') {
        const nl = /^\\\r?\n/.exec(s.slice(this.i, this.i + 3));
        if (nl) this.i += nl[0].length;
        else {
          const n = s[this.i + 1] ?? '';
          this.add('"\\$`'.includes(n) ? n : `\\${n}`);
          this.i += 2;
        }
      } else if (c === '$' || c === '`') this.dollar(true);
      else {
        this.add(c);
        this.i++;
      }
    }
  }

  /** From a `$` or a backtick: a quote, a command's output, a variable. */
  private dollar(inDouble: boolean): void {
    const { s } = this;
    const next = s[this.i + 1];
    if (s[this.i] === '`') {
      let text = '';
      let j = this.i + 1;
      for (; j < s.length && s[j] !== '`'; j++) {
        if (s[j] === '\\' && '`\\$'.includes(s[j + 1] ?? ' ')) j++;
        text += s[j];
      }
      if (j >= s.length) throw new Unread();
      this.i = j + 1;
      this.output(text, inDouble);
      return;
    }
    if (next === "'" && !inDouble) {
      this.ansi();
      return;
    }
    if (next === '"' && !inDouble) {
      this.i++;
      return;
    }
    if (next === '(') {
      const sum = /^\$\(\((?:[^()'"`]|\([^()'"`]*\))*\)\)/.exec(s.slice(this.i, this.i + 2000));
      if (sum) {
        this.i += sum[0].length;
        this.add(OUTPUT);
        return;
      }
      const from = this.i + 2;
      this.i = from;
      this.inner(')');
      this.add(TOPLEVEL.test(s.slice(from, this.i - 1)) ? this.toplevel() : OUTPUT);
      if (!inDouble) this.bareWord = true;
      return;
    }
    if (next === '{') {
      const from = this.i;
      this.i += 2;
      this.braces();
      this.add(s.slice(from, this.i));
      if (!inDouble || /[@*]\]?\}$/.test(this.word)) this.bareWord = true;
      return;
    }
    if (!inDouble && next !== undefined && /[\w@*#?!-]/.test(next)) this.bareWord = true;
    if (inDouble && next === '@') this.bareWord = true;
    this.add('$');
    this.i++;
  }

  /** The same clone's top folder has the same remotes: `.` for a word that is only that. */
  private toplevel(): string {
    const after = this.s.slice(this.i, this.i + 2);
    return this.word === '' && /^"?(?:[\s;&|)]|$)/.test(after) ? '.' : OUTPUT;
  }

  private output(text: string, inDouble: boolean): void {
    const r = new BashReader(text, this.depth + 1);
    this.out.push(mark('open'), ...r.read(), mark('close'));
    this.add(TOPLEVEL.test(text) ? this.toplevel() : OUTPUT);
    if (!inDouble) this.bareWord = true;
  }

  /** Past `${…}`, with the commands in it as steps. */
  private braces(): void {
    const { s } = this;
    const keep = { word: this.word, has: this.has, quoted: this.quoted, bareWord: this.bareWord };
    for (;;) {
      if (this.i >= s.length) throw new Unread();
      const c = s[this.i];
      if (c === '}') {
        this.i++;
        break;
      }
      if (c === '\\') this.i += 2;
      else if (c === '"') this.double();
      else if (c === '`' || (c === '$' && /[({]/.test(s[this.i + 1] ?? ''))) this.dollar(true);
      else this.i++;
    }
    Object.assign(this, keep);
  }

  private ansi(): void {
    const { s } = this;
    let j = this.i + 2;
    let text = '';
    for (; j < s.length && s[j] !== "'"; j++) {
      if (s[j] !== '\\') {
        text += s[j];
        continue;
      }
      const code = /^\\(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3}))/.exec(s.slice(j, j + 10));
      if (code) {
        const n = code[4] ? parseInt(code[4], 8) : parseInt(code[1] ?? code[2] ?? code[3], 16);
        text += n <= 0x10ffff ? String.fromCodePoint(n) : '';
        j += code[0].length - 1;
      } else {
        j++;
        text += ANSI[s[j]] ?? s[j] ?? '';
      }
    }
    if (j >= s.length) throw new Unread();
    this.quoted = true;
    this.add(text);
    this.i = j + 1;
  }

  /** Past a redirect and its file: neither is an argument. A heredoc's body is read at the line's end. */
  private redirect(): void {
    const { s } = this;
    if (/^\d+$/.test(this.word) && !this.quoted) {
      this.word = '';
      this.has = false;
    } else this.endWord();
    const op = /^(?:&>>?|<<<|<<-?|<>|<&|>>|>&|>\||<|>|&)/.exec(s.slice(this.i, this.i + 3))![0];
    this.i += op.length;
    if ((op === '<' || op === '>') && s[this.i] === '(') {
      this.i++;
      this.inner(')');
      this.add(OUTPUT);
      return;
    }
    while (s[this.i] === ' ' || s[this.i] === '\t') this.i++;
    const target = new BashReader(s, this.depth + 1);
    target.i = this.i;
    target.oneWord();
    this.i = target.i;
    this.out.push(...target.out);
    if (op === '<<' || op === '<<-') {
      this.heredocs.push({ delim: target.word, quoted: target.quoted || /\\/.test(s.slice(this.i - target.word.length - 1, this.i)), tabs: op === '<<-', shell: this.words.some((w) => SHELLS.test(programOf(w))) });
    }
  }

  private oneWord(): void {
    const { s } = this;
    while (this.i < s.length) {
      const c = s[this.i];
      if (/[\s;|&<>()]/.test(c)) return;
      if (c === "'") this.single();
      else if (c === '"') this.double();
      else if (c === '$' || c === '`') this.dollar(false);
      else if (c === '\\') {
        this.add(s[this.i + 1] ?? '');
        this.quoted = true;
        this.i += 2;
      } else {
        this.add(c);
        this.i++;
      }
    }
  }

  /** The bodies of the heredocs of the line just read: a shell's is a script, and an unquoted one runs the commands in it. */
  private bodies(): void {
    const { s } = this;
    for (const h of this.heredocs.splice(0)) {
      let body = '';
      while (this.i < s.length) {
        const e = s.indexOf('\n', this.i);
        const line = s.slice(this.i, e < 0 ? s.length : e);
        this.i = e < 0 ? s.length : e + 1;
        if ((h.tabs ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === h.delim) break;
        body += `${line}\n`;
      }
      if (h.shell) this.out.push(mark('open'), ...new BashReader(body, this.depth + 1).read(), mark('close'));
      else if (!h.quoted) {
        const r = new BashReader(body, this.depth + 1);
        while (r.i < body.length) {
          if (body[r.i] === '\\') r.i += 2;
          else if (body[r.i] === '`' || (body[r.i] === '$' && body[r.i + 1] === '(')) r.dollar(true);
          else r.i++;
        }
        this.out.push(...r.out);
      }
    }
  }
}

const PS_SINGLE = /['‘’‚‛]/;
const PS_DOUBLE = /["“”„]/;

class PowerShellReader extends Reader {
  read(): ShellStep[] {
    this.list(undefined);
    return this.out;
  }

  /** An assignment's right side is a command of its own: `$x = gh pr view 5`. */
  protected override push(step: ShellStep): void {
    const { words, bare } = step;
    if (words.length > 3 && /^\$[\w:{}]+$/.test(words[0]) && /^[-+*/.?]*=$/.test(words[1])) {
      this.out.push({ words: words.slice(0, 3), bare }, { words: words.slice(2), bare });
    } else this.out.push(step);
  }

  private list(end: ')' | '}' | undefined): void {
    const { s } = this;
    while (this.i < s.length) {
      const c = s[this.i];
      const two = s.slice(this.i, this.i + 2);
      if (c === '`') {
        const nl = /^`\r?\n/.exec(s.slice(this.i, this.i + 3));
        if (nl) {
          this.endWord();
          this.i += nl[0].length;
        } else {
          this.add(s[this.i + 1] ?? '');
          this.i += 2;
        }
      } else if (c === '\n') {
        this.endCommand();
        this.i++;
      } else if (/\s/.test(c)) {
        this.endWord();
        this.i++;
      } else if (two === '<#') {
        const e = s.indexOf('#>', this.i + 2);
        this.i = e < 0 ? s.length : e + 2;
      } else if (c === '#' && !this.has) {
        while (this.i < s.length && s[this.i] !== '\n') this.i++;
      } else if (c === '@' && !this.has && /^@['"‘’‚‛“”„][ \t]*\r?\n/.test(s.slice(this.i, this.i + 40))) this.hereString();
      else if (PS_SINGLE.test(c)) this.single();
      else if (PS_DOUBLE.test(c)) this.double();
      else if (two === '$(' || two === '@(' || two === '@{' || c === '(' || c === '{') {
        this.i += two === '$(' || two === '@(' || two === '@{' ? 2 : 1;
        this.inner(s[this.i - 1] === '{' ? '}' : ')');
        this.add(OUTPUT);
        this.bareWord = true;
      } else if (c === end) {
        this.endCommand();
        this.i++;
        return;
      } else if (c === ';' || c === '|' || c === '&' || c === ')' || c === '}') {
        this.endCommand();
        this.i++;
      } else if (c === '>' || c === '<') {
        if (/^[\d*]$/.test(this.word)) {
          this.word = '';
          this.has = false;
        } else this.endWord();
        const op = /^(?:>>?&?\d?|<)\s*/.exec(s.slice(this.i, this.i + 40))![0];
        this.i += op.length;
        if (/&\d/.test(op)) continue;
        const at = this.words.length;
        while (this.i < s.length && !/[\s;|)}]/.test(s[this.i])) {
          if (PS_SINGLE.test(s[this.i])) this.single();
          else if (PS_DOUBLE.test(s[this.i])) this.double();
          else this.add(s[this.i++]);
        }
        this.word = '';
        this.has = this.quoted = this.bareWord = false;
        this.words.length = at;
      } else {
        if ((c === '$' && /[\w{]/.test(s[this.i + 1] ?? '')) || (c === '@' && !this.has && /\w/.test(s[this.i + 1] ?? ''))) this.bareWord = true;
        if (two === '${') {
          const e = s.indexOf('}', this.i);
          if (e < 0) throw new Unread();
          this.add(s.slice(this.i, e + 1));
          this.i = e + 1;
        } else {
          this.add(c);
          this.i++;
        }
      }
    }
    if (end) throw new Unread();
    this.endCommand();
  }

  private inner(end: ')' | '}'): void {
    const r = new PowerShellReader(this.s, this.depth + 1);
    r.i = this.i;
    r.list(end);
    this.i = r.i;
    this.out.push(...r.out);
  }

  private single(): void {
    const { s } = this;
    this.i++;
    this.quoted = true;
    this.add('');
    for (;;) {
      if (this.i >= s.length) throw new Unread();
      if (PS_SINGLE.test(s[this.i])) {
        if (!PS_SINGLE.test(s[this.i + 1] ?? '')) {
          this.i++;
          return;
        }
        this.i++;
      }
      this.add(s[this.i++]);
    }
  }

  private double(): void {
    this.i++;
    this.quoted = true;
    this.add('');
    for (;;) {
      if (this.i >= this.s.length) throw new Unread();
      if (PS_DOUBLE.test(this.s[this.i])) {
        if (!PS_DOUBLE.test(this.s[this.i + 1] ?? '')) {
          this.i++;
          return;
        }
        this.i++;
        this.add(this.s[this.i++]);
      } else this.inText();
    }
  }

  /** One character of expandable text, or the command in `$(…)`. */
  private inText(): void {
    const { s } = this;
    if (s[this.i] === '`') {
      this.add(s[this.i + 1] ?? '');
      this.i += 2;
    } else if (s[this.i] === '$' && s[this.i + 1] === '(') {
      this.i += 2;
      const from = this.i;
      this.inner(')');
      this.add(TOPLEVEL.test(s.slice(from, this.i - 1)) && this.word === '' && PS_DOUBLE.test(s[this.i] ?? '') ? '.' : OUTPUT);
    } else this.add(s[this.i++]);
  }

  private hereString(): void {
    const { s } = this;
    const literal = PS_SINGLE.test(s[this.i + 1]);
    const close = (literal ? /\r?\n['‘’‚‛]@/g : /\r?\n["“”„]@/g);
    const from = s.indexOf('\n', this.i);
    close.lastIndex = Math.max(from - 1, 0);
    const m = close.exec(s);
    if (!m) throw new Unread();
    this.quoted = true;
    this.add('');
    this.i = from + 1;
    if (literal) this.add(s.slice(this.i, m.index));
    else while (this.i < m.index) this.inText();
    this.i = m.index + m[0].length;
  }
}
