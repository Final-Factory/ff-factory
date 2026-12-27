// w9813: a worker's Bash command that would fan GitHub calls out in parallel on the shared account is refused before it runs.
// On 2026-12-18 at 14:38 UTC one worker's Python script read the jobs of ~2,400 runs with eight threads through urllib (past
// gh and its shim): GitHub's per-minute limit refused every caller of lothsahn's token for ten minutes, the portal's CI waits
// paused and two merges were refused, with 4,486 of the hour's 5,000 calls still left. The throttle (server/ghThrottleHub.ts)
// paces gh; this catches what goes around it: threads, process pools, asyncio, Promise.all, `xargs -P`, GNU parallel and
// `gh … &` in a loop, in the command itself or in the script file it runs. The refusal points at ff-runs.
import fs from 'node:fs';
import path from 'node:path';
import { shellSteps } from './shellSteps.ts';

/** Code that runs calls at once: threads or processes, async gathers. It counts in a script file a command runs, or in a program
 * written inline (`python -c`, `node -e`, a heredoc), never in a plain command's arguments (`grep -n Promise.all x.ts`). */
const CODE_PARALLEL = /\bThreadPoolExecutor\b|\bProcessPoolExecutor\b|\bconcurrent\.futures\b|\bmultiprocessing\b|\bthreading\.Thread\b|\basyncio\.gather\b|\baiohttp\b|\bhttpx\.AsyncClient\b|\bPromise\.(all|allSettled|any)\s*\(/;
/** The shell's own fan-outs: xargs -P, GNU parallel, PowerShell jobs. */
const SHELL_PARALLEL = /\bxargs\b[^\n|;]*\s-P\s*\d*|\bparallel\s+[^\n]*\bgh\b|\bStart-Job\b|\bForEach-Object\s+-Parallel\b/;
const PARALLEL = new RegExp(`${CODE_PARALLEL.source}|${SHELL_PARALLEL.source}`);
/** A program written into the command: `-c`, `-e`, `-Command`, a heredoc. */
const INLINE = /\s-(c|e|Command)\s|<</;
/** Calls to GitHub's API: its host, the gh CLI as a subprocess, or a GitHub client library. */
const GITHUB = /api\.github\.com|["'`]gh["'`]|\bgh\s+(api|run|pr|issue|repo|release|workflow|search)\b|\bPyGithub\b|\bfrom github import\b|\bOctokit\b|\b@octokit\//;
/** `gh …&` (a call sent to the background) inside a loop. */
const BACKGROUND_GH = /\b(for|while)\b[\s\S]*\bgh\s+\S[^\n;]*[^&]&(\s|;|$)[\s\S]*\bdone\b/;

const SCRIPT = /\.(?:py|mjs|cjs|js|ts|sh|ps1|rb|pl)$/i;
const INTERPRETER = /^(?:python[\d.]*|py|node|bash|sh|zsh|pwsh|powershell|ruby|perl|deno|bun|tsx|ts-node)$/i;
/** Words that run the command after them: `timeout 60 node x.mjs`, `uv run --with pillow python3 x.py`. */
const WRAPPER = /^(?:sudo|time|nice|env|exec|npx|nohup|timeout|uv|run|xvfb-run)$/i;
/** A wrapper's options that take the next word. */
const VALUED = /^(?:--(?:with|from|python|project|directory|env-file|signal|kill-after)|-[sku])$/;

/** An interpreter's options whose next word is a file it loads, or that say it loads one. */
const LOADS = /^(?:--(?:import|require|loader|experimental-loader)|-r)(?:=(.*))?$/;
/** An interpreter's options whose next word is a file it does not run as its script. */
const FILE_OPTION = /^--(?:env-file(?:-if-exists)?|watch-path|rcfile|init-file)$/;
/** The program is in the command (`-c`, `-e`) or comes on standard input (`-`): the words after it are its arguments. */
const GIVEN_HERE = /^(?:-[a-z]*c|-p?e|-p|--eval|--print|-)$/;
const SHELL = /^(?:bash|sh|zsh|dash|ksh)$/i;
/** Commands that only read, write or name what they are given: a path or a command in their arguments is not run. */
const READS = /^(?:echo|printf|e?grep|fgrep|rg|ag|cat|head|tail|less|jq|wc|sort|uniq|cut|diff|cmp|ls|test|\[|which|type|git|gh|ff-pr|sed|[gmn]?awk|cp|mv|rm|mkdir|touch|chmod|ln|stat|file|du|tee|read)$/i;
const MAX_NESTED = 4;

const nameOf = (w: string) => w.replace(/\\/g, '/').split('/').pop()!.replace(/\.exe$/i, '');

/** A program and the words handed to it: `by` its file, `-` for standard input, else `text`, the program itself. */
interface Handed {
  by?: string;
  text?: string;
  args: string[];
}

/** A program reads its arguments or its input. */
const TAKES_ARGS = /argv\b|\bARGV\b|\bargparse\b|\boptparse\b|\bgetopts?\b|\bdocopt\b|\bclick\b|\btyper\b|\bfire\b|\bparseArgs\b|\bDeno\.args\b|\bfileinput\b|\binput\s*\(|\$(?:[@*0-9]|\{[@*0-9])|[$@]args\b|\bparam\s*\(|\bshift\b/;
/** A program loads or runs code that it does not name as text: `runpy`, `import(x)`, `require(x)`, `exec(…)`. */
const LOADS_CODE = /\brunpy\b|\bimportlib\b|\b__import__\b|\bexecfile\b|\bcreateRequire\b|\brunIn(?:This|New)?Context\b|(?<![.\w])(?:exec|eval|import|require)\s*\((?!\s*["'`][^"'`$]*["'`]\s*\))|\bnew\s+(?:Worker|Function|vm\.Script)\b/;
/** A program names a module or a call that starts other programs. */
const STARTER = /subprocess|child_process|\bos\.(?:system|popen|exec|spawn|posix_spawn|startfile)|\bfrom\s+os\s+import\b|\bpty\b|\bpexpect\b|\bexeca|["']zx["']|cross-spawn|["'](?:node:)?cluster["']|\bBun\.(?:spawn|\$)|\bDeno\.(?:run|Command)|\bcommands\.getoutput/;
/** A start: its first word when that is written out, and the rest of that text. */
const STARTS = /(?:\b(?:subprocess|sp|child_process|cp|Bun|Deno)\.\w*|\bos\.(?:system|popen|exec|spawn|posix_spawn|startfile)\w*|(?<![.\w])(?:run|Popen|call|check_call|check_output|getoutput|system|popen|spawn(?:Sync)?|exec(?:Sync|File|FileSync|a)?|fork|\$))\s*(?:\(\s*\[?|`)\s*(?:f?["'`]?([\w./-]+)(?=["'`\s])([^"'`\n]*))?/g;
const INTO_INTERPRETER = /[;&|]\s*(?:[\w./-]*\/)?(?:python[\d.]*|node|ba?sh|zsh|xargs|env|ruby|perl|deno|bun)(?![\w-])/;
/** Shell, Ruby and Perl run a word of theirs in too many ways to tell apart. */
const SHELL_LIKE = /\.(?:sh|ps1|rb|pl)$/i;

/**
 * Whether a program may run a file it is given: it reads its arguments and starts code other than a named reader (`git`, `rg`).
 * One that names a way to start programs, but shows no start this knows, may.
 * `texts`: the program and the modules it imports. A start this knows in one hides none in another.
 */
export function mayRunItsArguments(texts: readonly string[], shellLike = false): boolean {
  if (!texts.some((t) => TAKES_ARGS.test(t))) return false;
  if (shellLike || texts.some((t) => LOADS_CODE.test(t))) return true;
  const starters = texts.filter((t) => STARTER.test(t));
  return starters.some((t) => !startsOf(t).length) || (starters.length > 0 && texts.some(startsOther));
}

const startsOf = (text: string) => [...text.matchAll(STARTS)];
/** A start of code other than a named reader; the module that names the starter may be another one (a helper's own `run`). */
const startsOther = (text: string): boolean =>
  startsOf(text).some((m) => !(m[1] && READS.test(nameOf(m[1]))) || /[;&|]/.test(m[2] ?? '') || INTO_INTERPRETER.test(text.slice(m.index, m.index + 400)));

/** Where the awk string that opens at `i` closes: its quote or the end of the program. */
function awkStringEnd(p: string, i: number): number {
  for (i++; i < p.length && p[i] !== '"'; i++) if (p[i] === '\\') i++;
  return i;
}

/** What an awk program hands a shell: all of a `system(…)`, whose parts awk joins, and its strings when it pipes to or from a command. */
function awkStarts(program: string): string[] {
  const plain = (t: string) => t.replace(/\\?["'`,[\]()]/g, ' ');
  const out: string[] = [];
  const call = /\bsystem\s*\(/g;
  for (let m = call.exec(program); m; m = call.exec(program)) {
    let i = call.lastIndex;
    for (let depth = 1; i < program.length; i++) {
      if (program[i] === '"') i = awkStringEnd(program, i);
      else if (program[i] === '(') depth++;
      else if (program[i] === ')' && !--depth) break;
    }
    out.push(plain(program.slice(call.lastIndex, i)));
    call.lastIndex = i;
  }
  const into: string[] = [];
  let read = 0;
  for (const m of program.matchAll(/(?<!\|)\|&?\s*\\?"/g)) {
    const quote = m.index + m[0].length - 1;
    if (quote < read) continue; // inside the string read last
    read = awkStringEnd(program, quote);
    into.push(program.slice(quote + 1, read));
  }
  if (!into.length && !/\|&?\s*getline\b/.test(program)) return out;
  out.push(...into.map(plain));
  // A file's name alone is data (`$1 == "a.ts"`), unless it is the command itself or a shell reads what is printed.
  const shell = into.some((c) => /^\s*(?:\S*\/)?(?:ba|z|da|k)?sh\b/.test(c));
  for (let i = program.indexOf('"'); i >= 0; i = program.indexOf('"', i + 1)) {
    const end = awkStringEnd(program, i);
    const text = program.slice(i + 1, end);
    if (shell || /\S\s+\S/.test(text) || /^\s*\|&?\s*getline\b/.test(program.slice(end + 1, end + 40))) out.push(plain(text));
    i = end;
  }
  return out;
}

const MAX_MODULES = 20;
const MAX_LOOKUPS = 400;
/** The files that may hold the modules a program imports from its own folders: Python's by name, the others by `./`. */
function modulesOf(text: string, dir: string, python: boolean): string[] {
  if (!python) return [...text.matchAll(/(?:\bfrom|\bimport|\brequire\s*\()\s*["'](\.{1,2}\/[^"'\n]+)["']/g)].flatMap((m) => (SCRIPT.test(m[1]) ? [m[1]] : ['.js', '.ts', '.mjs', '.cjs', '/index.js', '/index.ts'].map((e) => m[1] + e))).map((f) => dir + f);
  const names: string[] = [];
  for (const m of text.matchAll(/(?:^|[;:])[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import[ \t]+\(?([\w, \t]*)|import[ \t]+([\w., \t]+))/gm)) {
    const listed = (m[2] ?? m[3]).split(',').map((n) => n.trim().split(/\s/)[0]).filter(Boolean).slice(0, MAX_LOOKUPS);
    const from = m[1]?.replace(/^\.+/, '');
    if (from === undefined) names.push(...listed);
    else names.push(...(from ? [from] : []), ...listed.map((n) => (from ? `${from}.${n}` : n)));
  }
  return names.map((n) => `${dir}${n.replace(/\./g, '/')}.py`);
}

/** A program's text, then the modules of its own folders that it imports, as one of them may do the starting. */
function withModules(own: string | undefined, file: string, textOf: (s: string) => string | undefined): string[] | undefined {
  if (own === undefined) return undefined;
  const texts = [own];
  const seen = new Set([file]);
  const next = [{ text: own, file }];
  for (const at of next) {
    for (const f of modulesOf(at.text, at.file.replace(/[^\\/]*$/, ''), !/\.[cm]?[jt]s$/i.test(at.file))) {
      if (seen.has(f) || texts.length > MAX_MODULES || seen.size > MAX_LOOKUPS) continue;
      seen.add(f);
      const text = textOf(f);
      if (text === undefined) continue;
      texts.push(text);
      next.push({ text, file: f });
    }
  }
  return texts;
}

/** The files a program given in the command (`python3 -c`, `node -e`, a heredoc) loads or starts. */
function inlineLoads(text: string, depth: number, handed: Handed[]): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(?:(?:import|from|require|fork|run_path|execfile)\s*\(?\s*|exec\s*\(\s*(?:compile\s*\(\s*)?(?:open|Path|pathlib\.Path)\s*\(\s*)["'`]([^"'`\n]+)["'`]/g)) if (SCRIPT.test(m[1])) out.push(m[1]);
  // `subprocess.run(["python3", "jobs.py"])`, `os.system("python3 jobs.py")`: its words as a command.
  for (const m of text.matchAll(/\b(?:run|Popen|call|check_call|check_output|system|popen|spawn(?:Sync)?|exec(?:Sync|File|FileSync)?)\s*\(([^)\n]*)/g)) out.push(...scriptsIn(m[1].replace(/["'`,[\]]/g, ' '), depth + 1, handed));
  return out;
}

/**
 * The files an interpreter given `args` runs: what it loads first and its script; with `--test` every file named. The words
 * after the script are its arguments: they go to `handed`, for textsOf to judge by what the script does with them (w11665).
 */
function interpreted(args: readonly string[], shell: boolean, depth: number, handed: Handed[]): string[] {
  const out: string[] = [];
  const all = args.includes('--test');
  for (let i = 0; i < args.length; i++) {
    const load = LOADS.exec(args[i]);
    if (load && !shell) {
      const f = load[1] ?? args[++i] ?? '';
      if (SCRIPT.test(f)) out.push(f);
    } else if (FILE_OPTION.test(args[i])) i++;
    else if (GIVEN_HERE.test(args[i])) {
      if (args[i] === '-') handed.push({ by: '-', args: args.slice(i + 1) });
      else {
        const program = args[i + 1] ?? '';
        out.push(...(shell ? scriptsIn(program, depth + 1, handed) : inlineLoads(program, depth, handed)));
        handed.push({ text: program, args: args.slice(i + 2) });
      }
      break;
    } else if (SCRIPT.test(args[i]) && !args[i].startsWith('-')) {
      out.push(args[i]);
      if (all) continue;
      handed.push({ by: args[i], args: args.slice(i + 1) });
      break;
    }
  }
  return out;
}

/** The bodies of a command's heredocs: a script it writes and then runs, or a program for an interpreter. */
const heredocs = (command: string): string[] => [...command.matchAll(/<<-?[ \t]*\\?(["']?)([\w.-]+)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2(?=[ \t\r]*(?:\n|$))/g)].map((m) => m[3]);
/** A script on an interpreter's standard input: `python3 < x.py`, `python3 - args < x.py`. */
const STDIN_SCRIPT = /(?:^|[\s;&|(/])(?:python[\d.]*|py|node|bash|sh|zsh|ruby|perl|deno|bun)(?:[ \t]+-\S*)*(?:[ \t]+-[ \t][^\n;&|<>]*)?[ \t]*<[ \t]*["']?([^\s"'<>|;&()]+)/gi;
/** Text or files piped into an interpreter that has no script of its own: `echo "…" | bash`, `cat x.py | python3 -`. */
const PIPED_IN = /\|[ \t]*(?:[\w./-]*\/)?(?:python[\d.]*|node|bash|sh|zsh)(?:[ \t]+-[su]?)*[ \t]*(?:$|[\n;&|)<])/i;

/**
 * The script files a command runs, as written (quotes off): the program of a simple command (`./a.sh`), or a script handed to
 * an interpreter (`python x.py`, `node --import ./t.ts y.ts`, `uv run --with x python3 z.py`), in the command itself or in a
 * command it gives another program as text (`ssh h "…"`, a heredoc, `cmd="…"; $cmd`). A script only named as an argument
 * (`grep -n x machine/daemon.ts`, `cat a.py`) is not run, so it is not read.
 */
export const scriptsOf = (command: string): string[] => [...new Set(scriptsIn(command, 0, []))];

function scriptsIn(command: string, depth: number, handed: Handed[]): string[] {
  const out: string[] = [];
  if (depth > MAX_NESTED || !command.trim()) return out;
  const steps = shellSteps(command)?.filter((s) => !s.scope).map((s) => s.words);
  const piped = PIPED_IN.test(command);
  // A command that does not parse is split at its separators and spaces.
  for (const words of steps ?? command.split(/&&|\|\||[;&|\n()]/).map((seg) => seg.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, '')).filter(Boolean))) {
    let i = 0;
    for (; i < words.length && /^\w+=/.test(words[i]); i++) if (/\s/.test(words[i])) out.push(...scriptsIn(words[i].replace(/^\w+=/, ''), depth + 1, handed));
    // Past wrappers and their options (`timeout 60`, `uv run -q --with pillow`) to the program.
    for (let wrapped = false; i < words.length; ) {
      const w = words[i];
      if (WRAPPER.test(w)) wrapped = true;
      else if (!wrapped || !(w.startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w))) break;
      i += wrapped && VALUED.test(w) ? 2 : 1;
    }
    const program = words[i];
    if (!program) continue;
    const name = nameOf(program);
    const rest = words.slice(i + 1);
    if (/^[gmn]?awk$/i.test(name)) for (const t of rest.flatMap(awkStarts)) out.push(...scriptsIn(t, depth + 1, handed));
    if (READS.test(name) && !(name === 'git' && rest.some((w) => /^(?:-x|--exec|foreach|run)$/.test(w)))) {
      if (piped) for (const w of rest) out.push(...(/\s/.test(w) ? scriptsIn(w, depth + 1, handed) : SCRIPT.test(w) ? [w] : []));
      continue;
    }
    if (SCRIPT.test(program)) out.push(program);
    // The first interpreter, and one given to it or to another program as a command.
    let own = true;
    for (let k = i; k < words.length; k++) {
      const n = nameOf(words[k]);
      if (!INTERPRETER.test(n) || (k > i && !/^(?:python[\d.]*|node|bash|sh|zsh|tsx|bun|deno|ruby|perl)$/.test(n))) continue;
      out.push(...interpreted(words.slice(k + 1), SHELL.test(n), depth, handed));
      if (k === i) own = SHELL.test(n);
    }
    // A command given as text, but not to a program whose arguments are its own data (`python3 a.py "…"`).
    if (own) for (const w of rest) if (/\s/.test(w)) out.push(...scriptsIn(w, depth + 1, handed));
  }
  for (const body of heredocs(command)) out.push(...scriptsIn(body, depth + 1, handed), ...inlineLoads(body, depth, handed));
  for (const m of command.matchAll(STDIN_SCRIPT)) if (SCRIPT.test(m[1])) out.push(m[1]);
  return out;
}

/** A path as the command wrote it, with $VAR and ${VAR} filled from `env`, a Git Bash /c/… path as C:/…, relative to `cwd`. */
export function resolveScript(p: string, env: Record<string, string | undefined>, cwd: string | undefined, platform = process.platform): string | undefined {
  let unknown = false;
  let s = p.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a: string, b: string) => {
    const v = env[a ?? b];
    if (v === undefined) unknown = true;
    return v ?? '';
  });
  if (unknown) return undefined;
  const P = platform === 'win32' ? path.win32 : path.posix;
  if (s.startsWith('~/')) s = P.join(env.HOME ?? env.USERPROFILE ?? '', s.slice(2));
  if (platform === 'win32') s = s.replace(/^\/([a-zA-Z])(?=\/)/, '$1:');
  return P.isAbsolute(s) ? s : cwd ? P.join(cwd, s) : undefined;
}

const MAX_SCRIPT = 512 * 1024;

/** The text a command runs: itself, and each script file it names that can be read (the first 512 KB). */
export function textsOf(command: string, env: Record<string, string | undefined>, cwd: string | undefined, read: (f: string) => string | undefined = readHead): { where: string; text: string }[] {
  const out = [{ where: 'the command', text: command }];
  const textOf = (s: string) => {
    const f = resolveScript(s, env, cwd);
    return f ? read(f) : undefined;
  };
  const handed: Handed[] = [];
  const run = new Set(scriptsIn(command, 0, handed));
  const direct = [...run];
  for (const h of handed) {
    const given = h.args.flatMap((w) => (/\s/.test(w) ? scriptsIn(w, 1, []) : [w.replace(/^--?[\w-]+=/, '')])).filter((w) => SCRIPT.test(w) && !run.has(w));
    if (given.length && runsThem(h, command, direct, textOf)) for (const w of given) run.add(w);
  }
  for (const s of run) {
    // A test file holds fan-outs as its data (ghFanOut.test.ts holds the 2026-12-18 script): running it calls nothing.
    if (/\.test\.[cm]?[jt]s$/i.test(s)) continue;
    const text = textOf(s);
    if (text) out.push({ where: s, text });
  }
  return out;
}

/** Whether a program may run the scripts it is handed; one whose text cannot be read may. */
function runsThem(h: Handed, command: string, direct: string[], textOf: (s: string) => string | undefined): boolean {
  // A program with no file of its own imports from the folder it runs in, in either language.
  const inline = (text: string) => [withModules(text, '', textOf)!, withModules(text, '.js', textOf)!];
  if (h.text !== undefined) return inline(h.text).some((t) => mayRunItsArguments(t)) || /\$(?:[@*0-9]|\{[@*0-9])/.test(h.text);
  if (h.by === '-') {
    const texts = [...heredocs(command).flatMap(inline), ...direct.map((s) => withModules(textOf(s), s, textOf))];
    return !texts.length || texts.some((t) => t === undefined || mayRunItsArguments(t));
  }
  const by = h.by!;
  // The command may write the script it then runs (`cat > a.py <<'E'`): its text is in the command.
  const written = command.split(/[\s"'>]+/).filter((w) => w.endsWith(nameOf(by))).length > 1 ? heredocs(command) : [];
  const texts = [withModules(textOf(by), by, textOf), ...written.map((t) => withModules(t, by, textOf))].filter((t) => t !== undefined);
  return !texts.length || texts.some((t) => mayRunItsArguments(t, SHELL_LIKE.test(by)));
}

function readHead(f: string): string | undefined {
  try {
    const fd = fs.openSync(f, 'r');
    try {
      const b = Buffer.alloc(MAX_SCRIPT);
      const n = fs.readSync(fd, b, 0, MAX_SCRIPT, 0);
      return b.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export const FAN_OUT_FIX =
  'Read run and job history with ff-runs (one call: `ff-runs -R <owner/repo> -L 400 --jobs`, cached and paced by the portal), or make the calls one after another through gh. Never threads, process pools, asyncio, Promise.all, xargs -P or `gh … &` on GitHub: the shared account allows about 900 points a minute, and a burst stops the portal\'s merges and CI waits for every worker (w9813, docs/github-throttle.md).';

/** Why a command is refused as a parallel fan-out of GitHub calls, else undefined. */
export function fanOutRefusal(command: string, env: Record<string, string | undefined> = {}, cwd?: string, read?: (f: string) => string | undefined): string | undefined {
  if (BACKGROUND_GH.test(command)) return `Refused (w9813): this command sends gh calls to the background in a loop, so they run at once on the shared GitHub account. ${FAN_OUT_FIX}`;
  for (const t of textsOf(command, env, cwd, read)) {
    const fanOut = t.where === 'the command' && !INLINE.test(t.text) ? SHELL_PARALLEL : PARALLEL;
    if (fanOut.test(t.text) && GITHUB.test(t.text)) return `Refused (w9813): ${t.where === 'the command' ? 'this command' : t.where} calls GitHub in parallel (${fanOut.exec(t.text)![0].trim()}). ${FAN_OUT_FIX}`;
  }
  return undefined;
}
