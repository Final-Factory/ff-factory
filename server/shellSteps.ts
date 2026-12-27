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
const JOBS = /^(?:start-job|sajb)$/;
/** PowerShell's commands that start another program or a job, and cmd's `start`. */
const STARTERS = new RegExp(`^(?:start-process|saps|start)$|${JOBS.source}`);
/** Options of cmd's `start`: `/d`, `/wait`, `/dC:/x`, `/wait/dC:/x` (`//d` in Git Bash). */
const CMD_OPTION = /^(?:\/{1,2}(?:min|max|separate|shared|low|normal|high|realtime|abovenormal|belownormal|wait|b|i|affinity|node|machine))*(?:\/{1,2}d(.*))?$/i;
const CMD_VALUED = /\/(?:affinity|node|machine)$/i;
/** Start-Process's parameters that take no value. */
const SWITCHES = ['wait', 'nonewwindow', 'passthru', 'loaduserprofile', 'usenewenvironment', 'whatif', 'confirm', 'verbose', 'debug'];
/** What may stand before a command's first word: a keyword, a wrapper or its option, a variable set for it. */
const BEFORE_COMMAND = /^(?:return|then|do|else|if|while|until|call|time|nohup|env|command|exec|sudo|!|\.|-\S*|\w+=.*)$/i;
/** Programs that run the rest of their words, whatever stands between: `sudo -u me bash`, `timeout 9 bash`. */
const RUNS_REST = /^(?:sudo|doas|env|timeout|nice|ionice|nohup|time|stdbuf|setsid|unbuffer|winpty|busybox|wsl|command|exec|builtin)$/;
/** Programs that hand on what they read, whole or in part. */
const PASSES_ON = /^(?:cat|tac|tee|sort|uniq|head|tail|sed|tr|grep|envsubst|iconv|dos2unix|pv|gc|get-content|out-string|tee-object|select-object|where-object|foreach-object|%|\?)$/;
/** A shell's options that take the next word. */
const SHELL_VALUED = /^(?:[-+][a-z]*[oO]|--(?:rcfile|init-file))$/;
const POWERSHELL_VALUED = ['executionpolicy', 'workingdirectory', 'outputformat', 'inputformat', 'configurationname', 'configurationfile', 'custompipename', 'windowstyle', 'version', 'psconsolefile', 'settingsfile'];
const TEXT_WORD = new RegExp(`^(?:${TEXT_FLAG})$`);
const TEXT_WORD_EQUALS = new RegExp(`^((?:${TEXT_FLAG})=)`);
const TOPLEVEL = /^\s*git\s+rev-parse\s+--show-toplevel\s*$/;
const MAX_DEPTH = 12;
/** The characters of kept and piped text startedSteps reads for one command: text built from itself doubles with every step. */
const MAX_TEXT = 1_000_000;
let textRead = 0;
/** Whether startedSteps reads as it did before w11721, which guard.ts judges too: what that refused stays refused. */
let older = false;
const spend = (texts: readonly string[]) => {
  for (const t of texts) textRead += t.length;
  if (textRead > MAX_TEXT) throw new TooMuch();
};
const fits = (texts: readonly string[]) => {
  let n = textRead;
  for (const t of texts) if ((n += t.length) > MAX_TEXT) throw new TooMuch();
};

/** The text does not parse: an open quote, or nesting deeper than anything a worker writes. */
class Unread extends Error {}

/** Commands that start commands, nested deeper than MAX_DEPTH. */
class TooDeep extends Error {}
/** Kept and piped text past MAX_TEXT. */
class TooMuch extends Error {}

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

/**
 * w11681: a second reading, judged beside shellSteps' own, never in its place: a program or job that a command starts is a
 * step of its own, in the folder it is told to run in, and what PowerShell assigns or returns is a command. `'too deep'`
 * when they nest further than this follows, `'too much'` when the texts they are given add up to more than it reads.
 */
export function startedSteps(command: string, shell: 'Bash' | 'PowerShell' = 'Bash', asBefore = false): ShellStep[] | 'too deep' | 'too much' | undefined {
  textRead = 0;
  older = asBefore;
  try {
    return shell === 'PowerShell' ? new PowerShellReader(command.replace(HERE_CALL, '$PWD'), 0, true).read() : new BashReader(command, 0, true).read();
  } catch (e) {
    if (e instanceof TooDeep) return 'too deep';
    if (e instanceof TooMuch) return 'too much';
    if (e instanceof Unread) return undefined;
    throw e;
  }
}

/** The folder the shell is in: `(Get-Location)`, `$PWD`, `$PWD.Path`, cmd's `%CD%`. */
const HERE_CALL = /\$?\((?:get-location|gl|pwd)\)(?:\.(?:provider)?path)?/gi;
const HERE = /^(?:\$(?:pwd|\{pwd\})(?:\.(?:provider)?path)?|%cd%)$/i;

/** A folder a shell was in, or the text of one that could not be read. */
export interface Place {
  dir?: string;
  lost?: string;
}

const MOVES = /^(?:cd|chdir|sl|set-location)$/;
const PUSHES = /^(?:pushd|push-location)$/;
const POPS = /^(?:popd|pop-location)$/;

/** w11721: whether these steps can take a shell back to a folder it was in before. */
export const goesBack = (steps: readonly ShellStep[]) =>
  steps.some(({ words }) => words.some((w) => PUSHES.test(programOf(w)) || POPS.test(programOf(w))) || (words.some((w) => MOVES.test(programOf(w))) && words.some((w) => /^(?:-|\+|~[-+]?\d*)$/.test(w))));

/** w11721: the folders a shell can go back to: its stack (`pushd`, `popd`; PowerShell names several) and where it was before (`cd -`). */
export class FolderTrail {
  private stacks = new Map<string, Place[]>();
  private current = '';
  private before: Place[] = [];
  private ahead: Place[] = [];
  private readonly ps: boolean;

  constructor(ps: boolean) {
    this.ps = ps;
  }

  /** For a subshell, whose moves this one does not see. */
  copy(): FolderTrail {
    const t = new FolderTrail(this.ps);
    t.stacks = new Map([...this.stacks].map(([k, v]) => [k, [...v]]));
    t.current = this.current;
    t.before = [...this.before];
    t.ahead = [...this.ahead];
    return t;
  }

  /** Where the command leaves a shell that is at `here`, or undefined when it moves nowhere. `to` reads a folder's text. */
  move(command: readonly string[], here: Place, to: (folder: string) => Place): Place | undefined {
    const words = command.slice(commandAt(command));
    const name = programOf(words[0] ?? '');
    const pops = POPS.test(name);
    const pushes = PUSHES.test(name);
    const ps = this.ps || name.endsWith('-location');
    if (!pops && !pushes && !MOVES.test(name)) return undefined;
    let target: string | undefined;
    let stackName: string | undefined;
    let stay = false;
    let counted: string | undefined;
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      const p = ps ? parameter(w) : undefined;
      if (p && names(p.name, 'stackname')) stackName = (p.value ?? words[++i] ?? '').toLowerCase();
      else if (p) target ??= p.value;
      else if (!ps && (pushes || pops) && w === '-n') stay = true;
      else if (!ps && (pushes || pops) && /^[-+]\d+$/.test(w)) counted = w;
      else if (!/^-[A-Za-z@-]/.test(w) && w !== '--') target ??= w;
    }
    const key = stackName ?? this.current;
    let stack = this.stacks.get(key);
    if (!stack) this.stacks.set(key, (stack = []));
    const go = (place: Place): Place => {
      this.before.push(here);
      return place;
    };
    if (counted !== undefined) {
      // An entry by its number: the stack is not followed past it.
      const lost = `${name} ${counted}`;
      if (pushes) stack.push(here);
      stack.fill({ lost });
      return stay ? undefined : go({ lost });
    }
    if (pops) {
      const top = stack.pop();
      return top && !stay ? go(top) : undefined;
    }
    if (target === undefined) {
      if (pushes && !ps && stack.length) {
        const top = stack.pop()!;
        stack.push(here);
        return go(top);
      }
      if (pushes && ps) stack.push(here);
      else if (stackName !== undefined) this.current = stackName;
      return undefined;
    }
    if (stay) {
      stack.push(to(target));
      return undefined;
    }
    if (pushes) stack.push(here);
    if (target === '-' || (!ps && target === '~-')) {
      const last = this.before.pop() ?? { lost: target };
      if (ps) this.ahead.push(here);
      else this.before.push(here);
      return last;
    }
    if (ps && target === '+') return go(this.ahead.pop() ?? { lost: target });
    if (!ps && target === '~+') return go(here);
    if (!ps && /^~[-+]?\d+$/.test(target)) return go({ lost: target });
    return go(target === '.' ? here : to(target));
  }
}

abstract class Reader {
  abstract read(): ShellStep[];
  protected i = 0;
  readonly out: ShellStep[] = [];
  protected words: string[] = [];
  protected bare = new Set<string>();
  private quotedWords: boolean[] = [];
  /** Where in `out` the steps of the blocks and brackets of the command being read begin. */
  private from = 0;
  protected word = '';
  protected has = false;
  protected quoted = false;
  protected bareWord = false;
  protected readonly s: string;
  protected readonly depth: number;
  /** What the command being read gets on its standard input, when the text shows it: each way it can be read. */
  protected input: readonly string[] | undefined;
  /** What the shell itself gets there, for a command in a group that reads it. */
  protected stdin: readonly string[] | undefined;
  /** What the command read last prints. */
  private printed: readonly string[] | undefined;
  /** What everything read so far prints, for a group of commands that is piped as one. */
  protected readonly said: string[] = [];
  /** What the brackets of the command being read print, and in PowerShell its quoted texts, which print themselves. */
  protected held: string[] = [];
  /** PowerShell's variables given a text in this command. */
  protected texts = new Map<string, string>();
  /** Whether this is startedSteps' reading. */
  protected readonly started: boolean;

  constructor(s: string, depth: number, started = false) {
    if (depth > MAX_DEPTH) throw new Unread();
    this.s = s;
    this.depth = depth;
    this.started = started;
  }

  protected add(text: string): void {
    this.word += text;
    this.has = true;
  }

  /** After the command before a `|`: what it prints is the next one's input. */
  protected pipe(): void {
    if (!this.started || older) return;
    this.input = this.printed ?? (this.held.length ? [this.held.join('\n')] : undefined);
    this.printed = undefined;
    this.held = [];
  }

  /** After a `;`: the next command is in no pipe with what came before. */
  protected endPipe(): void {
    this.held = [];
    this.input = undefined;
  }

  /** A reader of brackets in this text begins with what this one knows. */
  protected readingIn(r: Reader): void {
    r.stdin = this.input ?? this.stdin;
    r.texts = this.texts;
  }

  /** What the brackets just read print belongs to the command they stand in. */
  protected readOut(r: Reader): void {
    for (const t of r.said) this.held.push(t);
    this.printed = undefined;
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
    const from = this.from;
    this.from = this.out.length;
    if (!words.length) return;
    const input = this.input ?? this.stdin;
    const held = this.held;
    this.input = this.printed = undefined;
    this.held = [];
    if (data) {
      this.from = this.out.push({ words, bare, data });
      return;
    }
    const raw = fromInput({ words: [...words], bare: new Set(bare) });
    // The text a person reads (a title, a message) is not judged, as in guard.ts withoutTextArgs.
    for (let k = 0; k < words.length; k++) {
      if (words[k].includes(OUTPUT)) continue;
      if (k > 0 && quotedWords[k] && TEXT_WORD.test(words[k - 1])) words[k] = '';
      else if (quotedWords[k]) words[k] = words[k].replace(new RegExp(`${TEXT_WORD_EQUALS.source}[\\s\\S]*$`), '$1');
    }
    const step = fromInput({ words, bare });
    if (this.started) {
      const { steps, folder } = this.nested(this.parts(raw).at(-1)!.words, 0);
      // The blocks a command was given run in its folder too.
      const own = [...this.out.splice(folder === undefined ? this.out.length : from), ...this.parts(step), ...steps, ...this.fed(raw.words, input)];
      append(this.out, folder === undefined ? own : inFolder(folder, own));
      this.prints(raw.words, quotedWords, held, input);
    } else {
      this.push(step);
      append(this.out, this.nestedShell(raw.words));
    }
    this.from = this.out.length;
  }

  /** Keeps what a command prints, when its text shows it. */
  private prints(all: readonly string[], quoted: readonly boolean[], held: readonly string[], input: readonly string[] | undefined): void {
    if (older) return;
    // `{ …` and `while …` give their commands what they read; after `}` or `done` the whole group's texts are piped.
    if (input && /^(?:\{|while|until|if|for)$/.test(all[0])) this.stdin = input;
    if (all.length === 1 && /^(?:\}|done|fi|esac)$/.test(all[0])) {
      this.printed = this.said.length ? [this.said.join('\n')] : undefined;
      spend(this.printed ?? []);
      return;
    }
    const first = commandAt(all);
    const words = all.slice(first);
    const name = programOf(words[0] ?? '');
    const kept = this.assigned(words, quoted.slice(first), held);
    if (kept) {
      // `$x = 'text' | pwsh` pipes the text: what is piped on is the right side, which prints nothing by itself.
      this.printed = [...new Set(kept)].filter((t) => t.trim());
      spend(this.printed);
      return;
    }
    const texts = this.printedText(words, quoted[first] && (!first || /^return$/i.test(all[first - 1])), held);
    const echoed = /^(?:echo|write|write-output)$/.test(name) ? echoText(words.slice(1)) : name === 'printf' ? [printfText(words.slice(1))] : undefined;
    // What brackets in it print; PowerShell prints each value on a line of its own.
    if (echoed && held.length) echoed.push(held.join('\n'));
    const out = texts ?? echoed ?? (PASSES_ON.test(name) ? input : undefined);
    this.printed = out && [...new Set(out)].filter((t) => t.trim());
    if (!texts && !echoed) return;
    spend(this.printed!);
    if (this.printed!.length) this.said.push(this.printed![0]);
  }

  /** What a PowerShell assignment hands on to a pipe, and keeps in its variable. */
  protected assigned(_words: readonly string[], _quoted: readonly boolean[], _held: readonly string[]): string[] | undefined {
    return undefined;
  }

  /** What a PowerShell command that is only a value prints. */
  protected printedText(_words: readonly string[], _literal: boolean, _held: readonly string[]): string[] | undefined {
    return undefined;
  }

  /** The commands a shell reads from its standard input: `echo "…" | bash`, `"…" | pwsh -WorkingDirectory <dir>`, `… | iex`. */
  private fed(words: readonly string[], input: readonly string[] | undefined): ShellStep[] {
    const name = !older && input && readsInput(words);
    if (!name) return [];
    spend(input);
    const shell = SHELLS.test(name) ? 'Bash' : 'PowerShell';
    const read = [...input].reverse().map((t) => this.sub(name === 'cmd' ? t.replace(/\\/g, '/') : t, shell));
    // iex runs it in this shell, whose folder it can move.
    return read.flatMap((steps, i) => (name === 'iex' && i === read.length - 1 ? steps : [mark('open'), ...steps, mark('close')]));
  }

  protected push(step: ShellStep): void {
    this.out.push(step);
  }

  /** The commands in one, the one that runs last: PowerShell's assignment holds another. */
  protected parts(step: ShellStep): ShellStep[] {
    return [step];
  }

  /** What a command starts (another shell's text, the program Start-Process names), and the folder it is told to run in. */
  private nested(words: string[], level: number): { steps: ShellStep[]; folder?: string } {
    if (level > MAX_DEPTH) throw new TooDeep();
    const started = startedBy(words);
    const folder = started ? started.folder : shellFolder(words);
    const elsewhere = folder === undefined || HERE.test(folder) ? undefined : folder;
    if (!started) return { steps: this.nestedShell(words), folder: elsewhere };
    if (!started.command.length) return { steps: [], folder: elsewhere };
    const inner = this.nested(started.command, level + 1);
    const steps = [{ words: started.command, bare: new Set(started.command.filter((w) => /[$@]/.test(w))) }, ...inner.steps];
    return { steps: inner.folder === undefined ? [mark('open'), ...steps, mark('close')] : inFolder(inner.folder, steps), folder: elsewhere };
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
      else if (this.started) text = rest[rest.findIndex((w) => /^-(?:cwa|commandw[a-z]*)$/i.test(w)) + 1 || rest.length];
      shell = 'PowerShell';
    } else if (name === 'eval') text = rest.join(' ');
    else if (name === 'cmd') {
      const flag = rest.findIndex((w) => /^\/{1,2}[ck]$/i.test(w));
      if (flag >= 0) text = rest.slice(flag + 1).join(' ');
      // In cmd a backslash separates folders and never escapes.
      const slashed = this.started && flag >= 0 ? this.sub(cmdText(rest.slice(flag + 1)), shell) : [];
      if (slashed.length) return [mark('open'), ...slashed, mark('close')];
    } else {
      text = rest.filter((w) => !/^-command$/i.test(w)).join(' ');
      shell = 'PowerShell';
    }
    if (!text?.trim() || text === OUTPUT) return [];
    const steps = this.sub(text, shell);
    return name === 'eval' || name === 'iex' || name === 'invoke-expression' ? steps : [mark('open'), ...steps, mark('close')];
  }

  private sub(text: string, shell: 'Bash' | 'PowerShell'): ShellStep[] {
    if (this.started && this.depth >= MAX_DEPTH) throw new TooDeep();
    const reader = shell === 'PowerShell' ? new PowerShellReader(text, this.depth + 1, this.started) : new BashReader(text, this.depth + 1, this.started);
    try {
      return reader.read();
    } catch (e) {
      // The text reading still judges it. w11721: Bash runs the commands before the one that does not parse; PowerShell runs none, which the older reading covers.
      if (e instanceof Unread) return this.started && !older ? reader.out : [];
      throw e;
    }
  }
}

/** `out.push(...steps)` for any number of steps: a spread that long overflows the stack. */
const append = (out: ShellStep[], steps: readonly ShellStep[]) => {
  for (const s of steps) out.push(s);
};

/** Where a command's own first word stands, past `do`, `{`, `sudo` and the like. */
const commandAt = (words: readonly string[]) => {
  const at = words.findIndex((w) => !BEFORE_COMMAND.test(w) && !/^(?:\{|builtin)$/.test(w));
  return at < 0 ? words.length : at;
};

/** The shell a command starts to run what it reads from its input (`iex` for PowerShell's own), if it does. */
function readsInput(words: readonly string[]): string | undefined {
  let at = commandAt(words);
  const wrapped = words.slice(0, at + 1).some((w) => RUNS_REST.test(programOf(w)));
  const isShell = (w: string) => SHELLS.test(programOf(w)) || POWERSHELLS.test(programOf(w)) || programOf(w) === 'cmd';
  if (wrapped) at = words.findIndex(isShell);
  if (at < 0 || at >= words.length) return undefined;
  const name = programOf(words[at]);
  const rest = words.slice(at + 1);
  if (/^(?:iex|invoke-expression)$/.test(name)) return rest.every((w) => /^\$(?:_|input|psitem)$/i.test(w)) ? 'iex' : undefined;
  if (!isShell(name)) return undefined;
  if (name === 'cmd') return rest.some((w) => /^\/{1,2}[ck]/i.test(w)) ? undefined : name;
  const ps = POWERSHELLS.test(name);
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === '-' || w === '/dev/stdin') return name;
    if (!ps) {
      if (/^-[a-z]*c[a-z]*$/.test(w)) return undefined;
      if (/^-[a-z]*s[a-z]*$/.test(w)) return name;
      if (SHELL_VALUED.test(w)) i++;
      else if (!/^[-+]/.test(w)) return undefined;
      continue;
    }
    const p = parameter(w.replace(/^(?:--|\/)(?=[a-z]+$)/i, '-'));
    if (!p) return undefined; // a script's file, or a command
    if (names(p.name, 'command') || names(p.name, 'file')) return (p.value ?? rest[i + 1] ?? '-') === '-' ? name : undefined;
    if (p.name === 'cwa' || names(p.name, 'commandwithargs', 8) || names(p.name, 'encodedcommand') || p.name === 'ec') return undefined;
    if (p.value === undefined && (/^(?:wd|ep|ex|o|of|inp|if|w)$/.test(p.name) || POWERSHELL_VALUED.some((v) => names(p.name, v, 2)))) i++;
  }
  return name;
}

/** Text with echo's and printf's backslash escapes read. */
const unescaped = (t: string) =>
  t.replace(/\\(?:x([\da-fA-F]{1,2})|0?([0-7]{1,3})|([\s\S]))/g, (m, hex: string, oct: string, c: string) => (hex || oct ? String.fromCharCode(parseInt(hex ?? oct, hex ? 16 : 8)) : c === '\\' ? c : ANSI[c] ?? m));

/** What `echo` prints: as given, and with its escapes read, since shells differ. */
function echoText(args: readonly string[]): string[] {
  let i = 0;
  while (/^-[neE]+$|^-(?:inputobject|noenumerate)$/i.test(args[i] ?? '')) i++;
  const text = args.slice(i).join(' ');
  return args.slice(0, i).some((w) => /^-[nE]*e/.test(w)) ? [unescaped(text), text] : [text, unescaped(text)];
}

/** What `printf <format> <arguments>` prints: the format again for as long as arguments are left. */
function printfText(args: readonly string[]): string {
  const [format = '', ...values] = args[0] === '--' ? args.slice(1) : args;
  let out = '';
  let used = 0;
  do {
    const before = used;
    out += unescaped(format).replace(/%(?:%|[-+ #0]*[\d*]*(?:\.[\d*]+)?([a-zA-Z]))/g, (m, kind?: string) => {
      if (!kind) return '%';
      const v = values[used++] ?? '';
      return kind === 'b' ? unescaped(v) : v;
    });
    if (used === before) break;
    if (out.length > MAX_TEXT) throw new TooMuch();
  } while (used < values.length);
  return out;
}

/** What `cmd /c` was given, as text: a word that was quoted keeps its quotes, unless it is a command line itself. */
const cmdText = (words: readonly string[]) => (words.length > 1 ? words.map((w) => (/\s/.test(w) && !/[&|"]/.test(w) ? `"${w}"` : w)) : words).join(' ').replace(/\\/g, '/');

const mark = (scope: 'open' | 'close'): ShellStep => ({ words: [], bare: new Set(), scope });

/** `steps` as they run in `folder`, which does not outlive them. */
const inFolder = (folder: string, steps: readonly ShellStep[]): ShellStep[] => [mark('open'), { words: ['cd', folder], bare: new Set() }, ...steps, mark('close')];

/** A PowerShell parameter (`-Name`, `-Name:value`; a long dash is one too), its name in lower case. */
function parameter(w: string): { name: string; value?: string } | undefined {
  const m = /^[-\u2013-\u2015]([a-z]\w*)(?::([\s\S]*))?$/i.exec(w);
  return m ? { name: m[1].toLowerCase(), value: m[2] || undefined } : undefined;
}

/** Whether a parameter's name is `full` or a start of it at least `least` letters long. */
const names = (name: string, full: string, least = 1) => name.length >= least && full.startsWith(name);

/** The folder `pwsh -WorkingDirectory <dir>` (`-wd`) starts in. */
function shellFolder(words: readonly string[]): string | undefined {
  const at = words.findIndex((w) => POWERSHELLS.test(programOf(w)));
  if (at < 0 || /^(?:echo|printf|write-(?:output|host))$/i.test(words[0])) return undefined;
  for (let i = at + 1; i < words.length; i++) {
    const p = parameter(words[i].replace(/^(?:--|\/)(?=[a-z]+$)/i, '-'));
    if (!p) continue;
    if (names(p.name, 'command')) return undefined;
    if (p.name === 'wd' || names(p.name, 'workingdirectory', 2)) return p.value ?? words[i + 1] ?? '';
  }
  return undefined;
}

const unassigned = (w: string) => w.replace(/^\$[^=]*=/, '');

/** The program and arguments a STARTERS command runs, and the folder it is told to run them in. */
function startedBy(words: readonly string[]): { command: string[]; folder?: string } | undefined {
  // Past an assignment (`$p = Start-Process ...`), to the command's first word.
  const at = words.findIndex((w, i) => STARTERS.test(programOf(unassigned(w))) && words.slice(0, i).every((b) => BEFORE_COMMAND.test(b) || /^[$[]|=$/.test(b)));
  if (at < 0) return undefined;
  const name = programOf(unassigned(words[at]));
  const rest = words.slice(at + 1);
  if (name === 'start' && rest.slice(0, 4).some((w) => CMD_OPTION.test(w)) && !rest.some((w) => names(parameter(w)?.name ?? '', 'workingdirectory', 2))) return startedByCmd(rest);
  const job = JOBS.test(name);
  const free: string[] = [];
  let program: string | undefined;
  let args: string | undefined;
  let folder: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    // `'a', 'b'` is one value.
    const value = (first: string): string => {
      let v = first;
      while (i + 1 < rest.length && (v.endsWith(',') || rest[i + 1].startsWith(','))) v += rest[++i];
      return v;
    };
    const p = parameter(rest[i]);
    // A splat's values are not read: one may be a folder.
    if (!p && /^@\w/.test(rest[i])) folder ??= rest[i];
    else if (!p) free.push(value(rest[i]));
    else if (names(p.name, 'workingdirectory', 2)) folder = p.value ?? rest[++i] ?? '';
    else if (job) continue;
    else if (names(p.name, 'filepath') || p.name === 'pspath') program = p.value ?? rest[++i];
    else if (names(p.name, 'argumentlist') || p.name === 'args') args = value(p.value ?? rest[++i] ?? '');
    else if (p.value === undefined && !SWITCHES.some((s) => names(p.name, s))) i++;
  }
  if (job) return { command: [], folder };
  program ??= free.shift();
  const given = [...(args === undefined ? [] : [args]), ...free];
  return { command: program ? [program, ...given.flatMap(argumentWords)] : [], folder };
}

/** cmd's `start ["title"] [/d <dir>] [/options] <program> <arguments>`. */
function startedByCmd(rest: readonly string[]): { command: string[]; folder?: string } {
  let folder: string | undefined;
  let i = CMD_OPTION.test(rest[0]) ? 0 : 1;
  for (; i < rest.length && CMD_OPTION.test(rest[i]); i++) {
    const d = CMD_OPTION.exec(rest[i])?.[1];
    if (d !== undefined) folder = d || rest[++i] || '';
    else if (CMD_VALUED.test(rest[i])) i++;
  }
  return { command: rest.slice(i), folder };
}

/** Start-Process's arguments as the program gets them: joined with spaces, and taken apart again outside double quotes. */
const argumentWords = (list: string): string[] => (list.match(/(?:"[^"]*"|[^\s,"])+/g) ?? []).map((w) => w.replace(/"/g, ''));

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
      } else if (c === '|') {
        this.endCommand();
        const next = s[this.i + 1];
        if (next === '|') this.endPipe();
        else this.pipe();
        this.i += next === '|' || next === '&' ? 2 : 1;
      } else if (c === "'") this.single();
      else if (c === '"') this.double();
      else if (c === '$' || c === '`') this.dollar(false);
      else if (c === ';' || (c === '&' && s[this.i + 1] !== '>')) {
        this.endCommand();
        this.endPipe();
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
    const r = new BashReader(this.s, this.depth + 1, this.started);
    r.i = this.i;
    this.readingIn(r);
    r.list(end, data);
    this.i = r.i;
    this.readOut(r);
    this.out.push(mark('open'));
    append(this.out, r.out);
    this.out.push(mark('close'));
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
    const r = new BashReader(text, this.depth + 1, this.started);
    this.readingIn(r);
    this.out.push(mark('open'), ...r.read(), mark('close'));
    this.readOut(r);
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
    const target = new BashReader(s, this.depth + 1, this.started);
    target.i = this.i;
    target.oneWord();
    this.i = target.i;
    this.out.push(...target.out);
    if (op === '<<' || op === '<<-') {
      const shell = this.words.some((w) => SHELLS.test(programOf(w)));
      if (this.started && !shell) this.input = [this.bodyAhead(target.word, op === '<<-')];
      this.heredocs.push({ delim: target.word, quoted: target.quoted || /\\/.test(s.slice(this.i - target.word.length - 1, this.i)), tabs: op === '<<-', shell });
    } else if (op === '<<<' && this.started) this.input = [target.word];
  }

  /** The body of the heredoc just named, before the line it is on ends; the ones named before it come first. */
  private bodyAhead(delim: string, tabs: boolean): string {
    const lines = this.s.slice(this.i).split('\n').slice(1);
    const ends = (line: string, h: { delim: string; tabs: boolean }) => (h.tabs ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === h.delim;
    let from = 0;
    for (const h of this.heredocs) {
      const e = lines.findIndex((l, i) => i >= from && ends(l, h));
      if (e < 0) return '';
      from = e + 1;
    }
    const e = lines.findIndex((l, i) => i >= from && ends(l, { delim, tabs }));
    return lines.slice(from, e < 0 ? lines.length : e).join('\n');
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
      if (h.shell) this.out.push(mark('open'), ...new BashReader(body, this.depth + 1, this.started).read(), mark('close'));
      else if (!h.quoted) {
        const r = new BashReader(body, this.depth + 1, this.started);
        while (r.i < body.length) {
          if (body[r.i] === '\\') r.i += 2;
          else if (body[r.i] === '`' || (body[r.i] === '$' && body[r.i + 1] === '(')) r.dollar(true);
          else r.i++;
        }
        append(this.out, r.out);
      }
    }
  }
}

/** The backtick escapes that end a line or a word. */
const PS_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t' };
const PS_SINGLE = /['‘’‚‛]/;
const PS_DOUBLE = /["“”„]/;

const textKey = (w: string) => w.replace(/[{}]/g, '').toLowerCase();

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

  /** `$x = cmd`, `$x=cmd`, `$a = $b = cmd`, `[type]$x = cmd`, `return cmd` and `. cmd` run `cmd` in this shell. */
  protected override parts({ words, bare }: ShellStep): ShellStep[] {
    const parts: ShellStep[] = [];
    for (;;) {
      if (parts.length > MAX_DEPTH) throw new TooDeep();
      if (words.length > 1 && /^(?:return|\.)$/i.test(words[0])) {
        words = words.slice(1);
        continue;
      }
      const at = /^[$[]/.test(words[0]) ? words.findIndex((w) => w.includes('=')) : -1;
      const glued = at < 0 ? '' : words[at].slice(words[at].indexOf('=') + 1);
      const right = [...(glued ? [glued] : []), ...words.slice(at + 1)];
      if (at < 0 || (right.length < 2 && (older || !POPS.test(programOf(right[0] ?? ''))))) return [...parts, { words, bare }];
      parts.push({ words: words.slice(0, glued ? at + 1 : at + 2), bare });
      words = right;
    }
  }

  protected override assigned(words: readonly string[], quoted: readonly boolean[], held: readonly string[]): string[] | undefined {
    const glued = /^(\$[\w:{}]+)(\+?)=([\s\S]*)$/.exec(words[0] ?? '');
    const name = glued?.[1] ?? (/^\+?=$/.test(words[1] ?? '') ? words[0] : '');
    if (!/^\$[\w:{}]+$/.test(name)) return undefined;
    const text = held.join('\n');
    const all = glued?.[2] || (!glued && words[1] === '+=') ? (this.texts.get(textKey(name)) ?? '') + text : text;
    fits([all]);
    spend([text]);
    const at = glued ? (glued[3] ? 0 : 1) : 2;
    const right = glued?.[3] ? [glued[3], ...words.slice(1)] : words.slice(at);
    const value = this.value(right, !!glued?.[3] || quoted[at], held);
    this.texts.set(textKey(name), all);
    return value;
  }

  /** What the right side of an assignment prints. */
  private value(words: readonly string[], literal: boolean, held: readonly string[]): string[] {
    const echoed = /^(?:echo|write|write-output)$/i.test(words[0] ?? '') ? echoText(words.slice(1)) : [];
    return [...(this.printedText(words, literal, held) ?? []), ...echoed];
  }

  protected override printedText(words: readonly string[], literal: boolean, held: readonly string[]): string[] | undefined {
    const at = /^\$[\w:{}]+$/.test(words[0] ?? '');
    const known = words.map((w) => this.texts.get(textKey(w)) || undefined);
    if (known.some((t) => t !== undefined) && (at || /^(?:echo|write|write-output)$/i.test(words[0]))) {
      const said = words.map((w, i) => known[i] ?? w).slice(at ? 0 : 1);
      fits(said);
      return [said.join(' ')];
    }
    return literal || (words[0]?.startsWith(OUTPUT) && held.length) ? [held.join('\n'), held.join(''), words.join(' ')].filter((t) => !t.startsWith(OUTPUT)) : undefined;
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
        if (two === '||') this.i++;
        if (two === '||' || c === ';') this.endPipe();
        else if (c === '|') this.pipe();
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
    const r = new PowerShellReader(this.s, this.depth + 1, this.started);
    r.i = this.i;
    this.readingIn(r);
    r.list(end);
    this.i = r.i;
    this.readOut(r);
    append(this.out, r.out);
  }

  /** Keeps the quoted text that began at `from` in the word. */
  private hold(from: number): void {
    if (this.started) this.held.push(this.word.slice(from));
  }

  private single(): void {
    const { s } = this;
    const from = this.word.length;
    this.i++;
    this.quoted = true;
    this.add('');
    for (;;) {
      if (this.i >= s.length) throw new Unread();
      if (PS_SINGLE.test(s[this.i])) {
        if (!PS_SINGLE.test(s[this.i + 1] ?? '')) {
          this.i++;
          this.hold(from);
          return;
        }
        this.i++;
      }
      this.add(s[this.i++]);
    }
  }

  private double(): void {
    const from = this.word.length;
    this.i++;
    this.quoted = true;
    this.add('');
    for (;;) {
      if (this.i >= this.s.length) throw new Unread();
      if (PS_DOUBLE.test(this.s[this.i])) {
        if (!PS_DOUBLE.test(this.s[this.i + 1] ?? '')) {
          this.i++;
          this.hold(from);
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
      const next = s[this.i + 1] ?? '';
      this.add((this.started && !older && PS_ESCAPES[next]) || next);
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
    const start = this.word.length;
    this.add('');
    this.i = from + 1;
    if (literal) this.add(s.slice(this.i, m.index));
    else while (this.i < m.index) this.inText();
    this.i = m.index + m[0].length;
    this.hold(start);
  }
}
