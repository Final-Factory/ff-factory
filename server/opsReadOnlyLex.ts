/**
 * Reads a POSIX shell, PowerShell or cmd.exe script into its simple commands, for server/opsReadOnly.ts (w11622). Not a
 * full parser: it knows quotes, comments, heredocs, nesting and redirections, which is what tells a command from text.
 */

export interface Cmd {
  words: string[];
  line: number;
  /** Files its redirections write. */
  writes: string[];
  /** Heredoc and here-string bodies fed to it (PowerShell: the here-strings in it). A line below 1 is no body. */
  fed: { text: string; line: number }[];
}
export interface Lexed {
  cmds: Cmd[];
  /** PowerShell: the source with comments and string contents blanked, same length and lines. */
  masked: string;
  functions: { name: string; line: number }[];
}

const newCmd = (line: number): Cmd => ({ words: [], line, writes: [], fed: [] });
const newlines = (s: string) => s.split('\n').length - 1;

/** A POSIX shell script's simple commands, those inside $( ), backticks, ( ) and { } included. */
export function lexPosix(src: string, line0 = 1): Lexed {
  const out: Cmd[] = [];
  const functions: Lexed['functions'] = [];
  const pending: { cmd: Cmd; tag: string; dash: boolean }[] = [];
  let line = line0;
  let cmd = newCmd(line);
  let word: string | undefined;
  let want: '>' | '<' | '<<' | '<<-' | '<<<' | undefined;
  let depth = 0;
  let i = 0;
  const nested = (text: string, at: number) => {
    out.push(...lexPosix(text, at).cmds);
  };
  const endWord = () => {
    if (word === undefined) return;
    if (want === '>') cmd.writes.push(word);
    else if (want === '<<' || want === '<<-') pending.push({ cmd, tag: word, dash: want === '<<-' });
    else if (want === '<<<') cmd.fed.push({ text: word, line });
    else if (want === undefined) {
      if (!cmd.words.length) cmd.line = line;
      cmd.words.push(word);
    }
    want = undefined;
    word = undefined;
  };
  const endCmd = (drop = false) => {
    endWord();
    want = undefined;
    if (!drop && (cmd.words.length || cmd.writes.length)) out.push(cmd);
    cmd = newCmd(line);
  };
  /** From just after an opening `(`: the index of its closing one. */
  const closing = (from: number) => {
    let d = 1;
    let q = '';
    for (let k = from; k < src.length; k++) {
      const c = src[k];
      if (q !== "'" && c === '\\') k++;
      else if (q) {
        if (c === q) q = '';
      } else if (c === "'" || c === '"') q = c;
      else if (c === '(') d++;
      else if (c === ')' && --d === 0) return k;
    }
    return src.length;
  };
  /** `$(...)`, `$((...))` or a backtick at i: its commands are read on their own, the word keeps a mark. */
  const expansion = (): boolean => {
    let e: number;
    if (src[i] === '`') {
      e = i + 1;
      while (e < src.length && src[e] !== '`') e += src[e] === '\\' ? 2 : 1;
      nested(src.slice(i + 1, e), line);
    } else if (src[i] === '$' && src[i + 1] === '(') {
      e = closing(i + 2);
      if (src[i + 2] !== '(') nested(src.slice(i + 2, e), line);
    } else return false;
    word = `${word ?? ''}$(…)`;
    line += newlines(src.slice(i, e));
    i = e + 1;
    return true;
  };
  const heredocs = () => {
    for (const h of pending.splice(0)) {
      const at = line;
      const body: string[] = [];
      while (i < src.length) {
        const e = src.indexOf('\n', i);
        const l = src.slice(i, e < 0 ? src.length : e);
        i = e < 0 ? src.length : e + 1;
        line++;
        if ((h.dash ? l.replace(/^\t+/, '') : l) === h.tag) break;
        body.push(l);
      }
      h.cmd.fed.push({ text: body.join('\n'), line: at });
    }
  };
  while (i < src.length) {
    const c = src[i];
    const inTest = cmd.words.includes('[[') && !cmd.words.includes(']]');
    if (c === '\\') {
      if (src[i + 1] === '\n') line++;
      else word = (word ?? '') + (src[i + 1] ?? '');
      i += 2;
    } else if (c === "'") {
      const e = src.indexOf("'", i + 1);
      const text = src.slice(i + 1, e < 0 ? src.length : e);
      word = (word ?? '') + text;
      line += newlines(text);
      i = e < 0 ? src.length : e + 1;
    } else if (c === '"') {
      word ??= '';
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\') {
          if (!'"\\$`\n'.includes(src[i + 1] ?? '')) word += '\\';
          if (src[i + 1] === '\n') line++;
          else word += src[i + 1] ?? '';
          i += 2;
        } else if (!expansion()) {
          if (src[i] === '\n') line++;
          word += src[i++];
        }
      }
      i++;
    } else if (expansion()) {
      // read there
    } else if (c === '#' && word === undefined) {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '\n') {
      endCmd();
      line++;
      i++;
      heredocs();
      cmd.line = line;
    } else if (/\s/.test(c)) {
      endWord();
      i++;
    } else if (inTest && '<>()|&'.includes(c)) {
      word = (word ?? '') + c; // a comparison, not a redirection
      i++;
    } else if (c === '>' || c === '<' || (c === '&' && src[i + 1] === '>')) {
      if (word !== undefined && /^\d+$/.test(word)) word = undefined;
      endWord();
      if (c === '<' && src[i + 1] === '<') {
        want = src[i + 2] === '<' ? '<<<' : src[i + 2] === '-' ? '<<-' : '<<';
        i += want.length;
      } else if (src[i + 1] === '(' && c !== '&') {
        const e = closing(i + 2);
        nested(src.slice(i + 2, e), line);
        word = '/dev/fd/9';
        i = e + 1;
      } else {
        if (c === '&') i++;
        want = c === '<' ? '<' : '>';
        i++;
        while (src[i] === '>' || src[i] === '|') i++;
        if (src[i] === '&') {
          const dup = /^&(\d+|-)/.exec(src.slice(i, i + 4));
          i += dup ? dup[0].length : 1;
          if (dup) want = undefined;
        }
      }
    } else if (c === '(') {
      if (word !== undefined && /^\s*\)/.test(src.slice(i + 1, i + 20))) {
        functions.push({ name: word, line });
        word = undefined;
        cmd.words = [];
        i = src.indexOf(')', i) + 1;
      } else if (src[i + 1] === '(' && word === undefined) {
        const e = src.indexOf('))', i);
        line += newlines(src.slice(i, e < 0 ? src.length : e));
        i = e < 0 ? src.length : e + 2;
      } else {
        endCmd();
        depth++;
        i++;
      }
    } else if (c === ')') {
      endCmd(depth === 0); // with nothing open it ends a `case` pattern, which is no command
      if (depth) depth--;
      i++;
    } else if (c === ';' || c === '|' || c === '&') {
      endCmd();
      i++;
    } else {
      word = (word ?? '') + c;
      i++;
    }
  }
  endCmd();
  return { cmds: out, masked: src, functions };
}

/** Marks a word that began with a quote: as a statement's first word it is a string, not a command. */
const QUOTED = '\u0001';
/** What may stand before a PowerShell command in its statement. */
const PS_LEAD = /^([$[].*|\(…\).*|[-+*/%]?=|[!,]|return|throw|else|elseif|in|do|try|catch|finally|process|begin|end)$/i;
/** Statements that end at their closing brace, with no `;` needed. */
const PS_BLOCK = /^(if|else|elseif|foreach|for|while|switch|function|filter|try|catch|finally|do)\b/i;

/** A PowerShell script's commands, those inside $( ), ( ), @( ) and { } included; its masked text; the functions it makes. */
export function lexPowershell(src: string, line0 = 1): Lexed {
  const out: Cmd[] = [];
  const functions: Lexed['functions'] = [];
  const mask = src.replace(/[^\n]/g, ' ').split('');
  const stack: { cmd: Cmd; word: string; want: boolean }[] = [];
  let line = line0;
  let cmd = newCmd(line);
  let word: string | undefined;
  let want = false;
  let i = 0;
  const isFunction = () => /^(function|filter)$/i.test(cmd.words[0] ?? '') && cmd.words.length === 1;
  const endWord = () => {
    if (word === undefined) return;
    if (want) cmd.writes.push(word);
    else {
      if (!cmd.words.length) cmd.line = line;
      if (isFunction()) functions.push({ name: word.replace(/\(…\).*$/, '').replace(/^\w+:/, ''), line });
      cmd.words.push(word);
    }
    want = false;
    word = undefined;
  };
  const endCmd = () => {
    endWord();
    want = false;
    if (cmd.words.length || cmd.writes.length || cmd.fed.length) out.push(cmd);
    cmd = newCmd(line);
  };
  const open = () => {
    stack.push({ cmd, word: word ?? '', want });
    word = undefined;
    want = false;
    cmd = newCmd(line);
  };
  const close = () => {
    endCmd();
    const outer = stack.pop();
    if (!outer) return;
    cmd = outer.cmd;
    want = outer.want;
    word = `${outer.word}(…)`;
  };
  const skip = (to: number) => {
    line += newlines(src.slice(i, to));
    i = to;
  };
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    if (two === '<#') {
      const e = src.indexOf('#>', i);
      skip(e < 0 ? src.length : e + 2);
    } else if (c === '#' && word === undefined) {
      const e = src.indexOf('\n', i);
      i = e < 0 ? src.length : e;
    } else if (/^@['"][ \t\r]*\n/.test(src.slice(i, i + 80))) {
      const start = src.indexOf('\n', i) + 1;
      const e = src.indexOf(`\n${two[1]}@`, start - 1);
      const text = src.slice(start, e < 0 ? src.length : Math.max(start, e));
      cmd.fed.push({ text, line: line + 1 });
      word = (word ?? QUOTED) + text;
      skip(e < 0 ? src.length : e + 3);
    } else if (c === "'") {
      let e = i + 1;
      while (e < src.length && (src[e] !== "'" || src[e + 1] === "'")) e += src[e] === "'" ? 2 : 1;
      word = (word ?? QUOTED) + src.slice(i + 1, e).replaceAll("''", "'");
      skip(Math.min(src.length, e + 1));
    } else if (c === '"') {
      let e = i + 1;
      let text = '';
      while (e < src.length && (src[e] !== '"' || src[e + 1] === '"')) {
        if (src[e] === '$' && src[e + 1] === '(') {
          const from = e + 2;
          let k = from;
          for (let d = 1; k < src.length; k++) {
            if (src[k] === '(') d++;
            else if (src[k] === ')' && --d === 0) break;
          }
          const inner = lexPowershell(src.slice(from, k), line + newlines(src.slice(i, e)));
          out.push(...inner.cmds);
          for (let m = 0; m < inner.masked.length; m++) mask[from + m] = inner.masked[m];
          text += '$(…)';
          e = k + 1;
        } else if (src[e] === '`' || src[e] === '"') {
          text += src[e + 1] ?? '';
          e += 2;
        } else text += src[e++];
      }
      word = (word ?? QUOTED) + text;
      skip(Math.min(src.length, e + 1));
    } else if (c === '`') {
      if (/^`\r?\n/.test(src.slice(i, i + 3))) {
        endWord();
        skip(src.indexOf('\n', i) + 1);
      } else {
        word = (word ?? '') + (src[i + 1] ?? '');
        i += 2;
      }
    } else if (c === '\n' || c === ';' || c === '|' || (c === '&' && (word !== undefined || cmd.words.length > 0) && !/=$/.test(word ?? cmd.words.at(-1) ?? ''))) {
      mask[i++] = c;
      endCmd();
      if (c === '\n') line++;
      cmd.line = line;
    } else if (/\s/.test(c)) {
      endWord();
      i++;
    } else if (c === '>') {
      if (word !== undefined && /^[\d*]$/.test(word)) word = undefined;
      endWord();
      i++;
      if (src[i] === '>') i++;
      if (/^&\d/.test(src.slice(i, i + 2))) i += 2;
      else want = true;
    } else if (c === '(' || c === '{') {
      mask[i++] = c;
      if (c === '{') endFunctionName();
      open();
    } else if (c === ')' || c === '}') {
      mask[i++] = c;
      close();
      if (c === '}' && !/[.)[]/.test(src[i] ?? '')) {
        endWord();
        if (PS_BLOCK.test(cmd.words[0] ?? '')) endCmd();
      }
    } else {
      mask[i++] = c;
      word = (word ?? '') + c;
      if (c === ',' || c === '!' || word === '&' || (c === '=' && !cmd.words.length && word.startsWith('$'))) endWord();
    }
  }
  function endFunctionName(): void {
    if (isFunction()) endWord();
  }
  endCmd();
  while (stack.length) {
    cmd = stack.pop()!.cmd;
    endCmd();
  }
  for (const x of out) x.words = statement(x.words);
  return { cmds: out.filter((x) => x.words.length || x.writes.length || x.fed.length), masked: mask.join(''), functions };
}

/** The command in a PowerShell statement's words: `$x = Get-Item y` runs Get-Item, `key = value` and `'text'` run nothing. */
function statement(words: string[]): string[] {
  let w = words;
  if (/^[-+*/%]?=$/.test(w[1] ?? '') && !/^[$[]/.test(w[0])) return [];
  while (w.length && PS_LEAD.test(w[0])) w = w.slice(1);
  if (/^[&.]$/.test(w[0] ?? '') && !/^[$(]/.test(w[1] ?? '')) w = w.slice(1);
  else if (w[0]?.startsWith(QUOTED)) return [];
  const call = /^([A-Za-z][\w-]*)(\(…\).*)$/.exec(w[0] ?? ''); // rd($file)
  if (call) w = [call[1], call[2], ...w.slice(1)];
  return w.map((x) => x.replaceAll(QUOTED, ''));
}

/** A cmd.exe line's (or batch script's) commands. */
export function lexCmd(src: string, line0 = 1): Lexed {
  const out: Cmd[] = [];
  src.split('\n').forEach((text, n) => {
    if (/^\s*@?(rem\b|::)/i.test(text)) return;
    let cmd = newCmd(line0 + n);
    let word: string | undefined;
    let want = false;
    let quoted = false;
    const endWord = () => {
      if (word === undefined) return;
      (want ? cmd.writes : cmd.words).push(word);
      want = false;
      word = undefined;
    };
    const endCmd = () => {
      endWord();
      let w = cmd.words;
      if (w[0]) w[0] = w[0].replace(/^@/, '');
      if (/^for$/i.test(w[0] ?? '')) w = w.slice(w.findIndex((x) => /^do$/i.test(x)) + 1 || w.length);
      if (/^(else|do)$/i.test(w[0] ?? '')) w = w.slice(1);
      if (/^if$/i.test(w[0] ?? '')) {
        let k = 1;
        while (/^(\/i|not)$/i.test(w[k] ?? '')) k++;
        k += /^(exist|defined|errorlevel)$/i.test(w[k] ?? '') ? 2 : /==/.test(w[k] ?? '') ? 1 : 3;
        w = w.slice(k);
      }
      if (w.length || cmd.writes.length) out.push({ ...cmd, words: w });
      cmd = newCmd(line0 + n);
      want = false;
    };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '\\' && text[i + 1] === '"' && (quoted || text.slice(0, i).includes('"'))) {
        word = `${word ?? ''}"`; // how a program reads \" in its arguments
        i++;
      } else if (c === '"') {
        quoted = !quoted;
        word ??= '';
      } else if (quoted) word = (word ?? '') + c;
      else if (c === '^') word = (word ?? '') + (text[++i] ?? '');
      else if (/\s/.test(c)) endWord();
      else if (c === '>') {
        if (/^\d$/.test(word ?? '')) word = undefined;
        endWord();
        if (text[i + 1] === '>') i++;
        if (/^&\d/.test(text.slice(i + 1, i + 3))) i += 2;
        else want = true;
      } else if ('&|()'.includes(c)) endCmd();
      else word = (word ?? '') + c;
    }
    endCmd();
  });
  return { cmds: out, masked: src, functions: [] };
}
