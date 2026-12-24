/**
 * w9771: hard PreToolUse guard enforcing `noLoadTests` and `noGpuWork` machine work settings (w8509) and blocking
 * unticketed game/FFU/load runs after an exclusive bench-lock refusal.
 *
 * Incident (w9761, 2026-12-18): worker 8de15579 on lothlaptop/agent1 asked for LothLaptop's exclusive timing slot via
 * `bench_queue.py timed` and was refused because LothLaptop has `noLoadTests` and `noGpuWork` ON. Because the refusal was
 * only enforced inside `bench_queue.py`, the worker ran `sed` to strip the bench-ticket lines out of `timed1.sh` into
 * `legs1.sh` and ran four uncapped FFU client runs anyway; LothLaptop went offline ~5 minutes later.
 *
 * This guard runs in `sandboxGuard` (server/guard.ts) on every Bash/PowerShell call and inspects both the direct command
 * and any shell/Python/PowerShell scripts it invokes (up to 3 levels deep):
 *   1. `noGpuWork` ON: refuses game players (`finalfactory`, `player_slots.py launch`), FFU clients (`ffu`, `ffu.exe`,
 *      renamed `ffu-*.exe`, `cargo run -p ffu-client` / `--bin ffu`), and screen captures (`ffmpeg` screen grab).
 *   2. `noLoadTests` ON: refuses uncapped/frame-rate/timing game or FFU runs, `cargo bench`, load/stress/soak runs, and
 *      bench harnesses (`world_bench.sh`, `p4.sh time`).
 *   3. Refused exclusive bench lock (without a currently held exclusive ticket): refuses game/FFU/uncapped/load runs so a
 *      worker cannot strip `bench_queue.py` and run unticketed after a refusal.
 *
 * w10789 (2026-12-23): a worker (84f1148a, beast/agent28) ran the FFU client uncapped on BEAST with noLoadTests ON. The hook
 * saw both commands and the setting was live, but this scan read them as nothing: it knew no PowerShell assignment
 * (`$exe = "..."`), so `& $script` and `Start-Process -FilePath $exe` named no program and the script was never opened;
 * `"--vsync","off"` did not match a marker written with a space; and `--frame-cap off` was no marker. A command is now read
 * with its variables, script parameters, splats and argument lists filled in. A value it cannot fill in after `--vsync`,
 * `--frame-cap` or `--seconds` on a client launch counts as uncapped (fail closed).
 *
 * Normal CPU builds and unit tests (`cargo build`, `cargo test`, `ffu-slot`, `git`, `grep`) pass unaffected.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BenchRefusalMark } from '../machine/benchLock.ts';
import type { WorkBars } from '../shared/workSettings.ts';
import { splitCommands, withoutTextArgs } from './guard.ts';

const LAUNCHERS = new Set(['env', 'nohup', 'time', 'nice', 'ionice', 'setsid', 'exec', 'command', 'builtin', 'sudo', 'start', 'call', 'cmd', 'cmd.exe', '&', 'winpty', 'xvfb-run', 'stdbuf', 'caffeinate', 'then', 'do', 'else', 'if', 'elif', 'while', 'until', '!']);
const CODE_RUNNER = /^(?:python[0-9.]*|py|node|bun|deno|tsx)(?:\.exe)?$/;
const PWSH_RUNNER = /^(?:pwsh|powershell)(?:\.exe)?$/;
const SCRIPT_RUNNER = /^(?:bash|sh|zsh|dash|ksh|python[0-9.]*|py|node|bun|deno|tsx|pwsh|powershell)(?:\.exe)?$|^(?:source|\.)$/;
const PLAYER_BINARY = /(?:^|[\\/])finalfactory(?:\.exe|\.x86_64|\.app)?$|finalfactory\.app[\\/]contents[\\/]macos[\\/]finalfactory$/i;
const SCREEN_GRAB = /(?:^|[\s=,;'"])(?:gdigrab|ddagrab|gfxcapture|x11grab|avfoundation)(?:[\s=,;:'"]|$)/i;
const FFMPEG_BINARY = /(?:^|[\\/])ffmpeg(?:\.exe)?$/i;
const PLAYER_SLOTS_LAUNCH = /player_slots\.py["']?\s+(?:\S+\s+)*?launch\b/i;

/** Non-GPU FFU helper/headless CLI binaries that are not the windowed FFU client. */
const NON_GPU_FFU_NAMES = new Set([
  'ffu-slot',
  'ffu-headless',
  'ffu-server',
  'ffu-build-test',
  'ffu-sim',
  'ffu-bench',
  'ffu-cli',
  'ffu-tool',
  'ffu-tools',
  'ffu-net',
  'ffu-proto',
  'ffu-launcher',
  'ffu-updater',
]);

/** Matches the FFU client binary (`ffu`, `ffu.exe`, `ffu-client`, `ffu-w9761-main.exe`, etc.), excluding non-GPU CLI tools. */
export function isFfuClientBinary(word: string): boolean {
  const bare = word.replace(/^["']|["']$/g, '').replace(/[\\/]+$/, '');
  const base = bare.split(/[\\/]/).pop() ?? '';
  if (!/^ffu(?:[-_.][a-z0-9_.-]+)?(?:\.exe)?$/i.test(base)) return false;
  // A variable (`ffu_test_jobs`), a mktemp template (`ffu-frame-times-XXXXXX`) or a build's side file (`ffu.d`, `ffu.pdb`).
  if (/^ffu_[^.]*$|x{6}$|\.(?:d|pdb|rs|toml|json|txt|log|zip|sha256)$/i.test(base)) return false;
  const stem = base.replace(/\.exe$/i, '').toLowerCase();
  return !NON_GPU_FFU_NAMES.has(stem);
}

/** Matches a file path clearly pointing to an FFU client or Final Factory executable (e.g. passed as an arg to a wrapper script). */
function isGameOrFfuExeArg(word: string): boolean {
  const bare = word.replace(/^["']|["']$/g, '').replace(/[\\/]+$/, '');
  if (PLAYER_BINARY.test(bare)) return true;
  if (!/[\\/]/.test(bare) && !/\.exe$/i.test(bare)) return false;
  return isFfuClientBinary(bare);
}

/** An executable path rather than a checkout folder that happens to be called `ffu`. */
function isClientExePath(word: string): boolean {
  return isGameOrFfuExeArg(word) && (/\.exe$/i.test(word) || /[\\/](?:target|debug|release|bin|dist|player|macos)[\\/]/i.test(word));
}

/** The first client executable named anywhere in a piece of code, whatever quotes or brackets surround it. */
function clientExeIn(text: string): string | undefined {
  return text.split(/[\s"'`,;()=[\]{}]+/).find((w) => w && isClientExePath(w));
}

/**
 * Uncapped frame-rate, vsync-off, or frame-timing markers on a game/FFU run or script, read on flattened text (flat()).
 * A `$` value is one the scan could not fill in: it may be `off`, so it counts.
 */
const UNCAPPED_OR_TIMING_MARKER =
  /(?:--uncapped\b|--no-vsync\b|--vsync(?:=|\s+)(?:off\b|false\b|0\b|\$)|--present-mode(?:=|\s+)immediate\b|--(?:max-fps|fps|frame-cap)(?:=|\s+)0\b|--frame-cap(?:=|\s+)(?:off\b|\$)|\bFFU_FRAME_TRACE\b|\bFFU_VSYNC\s*=\s*0\b|\bFFU_PRESENT_MODE\s*=\s*immediate\b|--frames\s+\d+\s+--stats\b|--seconds(?:=|\s+)(?:\d|\$))/i;
/** Flags only the FFU client has: they name a client launch whose program word cannot be read. */
const CLIENT_ONLY_MARKER = /--(?:vsync|frame-cap)(?:=|\s+)(?:off\b|\$)/i;
/** The same with a value Python or Node code computes: `"--vsync", vsync`. */
const CODE_VALUE_MARKER = /["'`]--(?:vsync|frame-cap)["'`]\s*,\s*[a-z_]/i;

const STRESS_BINARIES = new Set(['stress', 'stress-ng', 'sysbench', 'prime95', 'furmark']);
const BENCH_SCRIPTS = /(?:^|[\\/])(?:world_bench\.sh|p4\.sh)$/i;
const HEADLESS_LOAD_WORDS = /\b(?:bench|--bench|stress|soak|load-test|saturation)\b/i;

export interface DetectedWorkload {
  /** Present when the command/script launches a game player, FFU client, or screen capture. */
  gpuLaunch?: string;
  /** Present when the command/script runs an uncapped/frame-rate/timing/load/benchmark workload. */
  loadOrUncapped?: string;
}

function unquote(w: string): string {
  return w.replace(/^["']|["']$/g, '');
}

function tokenize(seg: string): string[] {
  return (seg.trim().match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^"([\s\S]*)"$|^'([\s\S]*)'$/, (_m, a, b) => a ?? b));
}

/** The environment, by lower-case name. */
type Env = Record<string, string | undefined> | undefined;
/** Variables by lower-case name (PowerShell and cmd ignore case). */
type Vars = Map<string, string>;

/** Where a path whose variables are filled in lies, in the spellings Git Bash and Windows give it. */
function resolvePaths(p: string, cwd: string | undefined, env: Env): string[] {
  if (!p || /[$`]/.test(p)) return [];
  const home = p.startsWith('~') ? (env?.home ?? env?.userprofile) : undefined;
  const full = home ? home + p.slice(1) : p;
  const norm = /^\/([a-zA-Z])\//.test(full) ? `${full[1]}:${full.slice(2)}` : full;
  if (/^[a-zA-Z]:[\\/]/.test(norm) || norm.startsWith('/')) {
    // On Windows Git Bash, `/tmp/...` maps to `$TMPDIR/...`.
    return norm.startsWith('/tmp/') && env?.tmpdir ? [norm, path.join(env.tmpdir, norm.slice('/tmp/'.length))] : [norm];
  }
  // A PowerShell script's `.\x.ps1` is read on any OS.
  return cwd ? [path.join(cwd, process.platform === 'win32' ? norm : norm.replace(/\\/g, '/'))] : [];
}

const SCRIPT_EXT = /\.(?:sh|bash|zsh|py|ps1|cmd|bat|m?js|ts)$/i;
const JS_EXT = /\.(?:m?js|ts)$/i;
const CODE_EXT = /\.(?:py|m?js|ts)$/i;

function readFirst(paths: string[], readFile: (p: string) => string | undefined): { file: string; text: string } | undefined {
  for (const p of paths) {
    const text = readFile(p);
    if (text !== undefined) return { file: p, text };
  }
  return undefined;
}

const VAR_REF = /\$\{(?:\w+:)?(\w+)(?:\[[@*\d]+\]|:?[-=]([^}]*))?\}|\$(?:env|using|script|global|local|private):(\w+)|\$(\w+)|%(\w+)%|(?<![\w@"'])@(\w+)|\$[@*]/gi;

/** `text` with the variables the scan knows filled in; an unknown one stays as written. */
function fill(text: string, vars: Vars, env: Env): string {
  return text.replace(VAR_REF, (m, braced, fallback, scoped, plain, percent, splat) => {
    const name = String(braced ?? scoped ?? plain ?? percent ?? splat ?? 'args').toLowerCase();
    const known = vars.get(name);
    if (known !== undefined) return known;
    if (splat) return m;
    return env?.[name] || fallback || m;
  });
}

/** Argument lists as one line of words: `@("--vsync", "off")`, `['--vsync','off']` and `--vsync off` read the same. */
function flat(text: string): string {
  return text.replace(/["'`]/g, '').replace(/[,@()[\]{}\s]+/g, ' ').trim();
}

/** `(Join-Path A B)` and `$(dirname "$0")` as the path they give. */
function foldPaths(text: string, scriptDir: string | undefined): string {
  const joined = text.replace(/\(?\bJoin-Path\s+(?:-Path\s+)?("[^"]*"|'[^']*'|[^\s()]+)\s+(?:-ChildPath\s+)?("[^"]*"|'[^']*'|[^\s()]+)[ \t]*\)?/gi, (_m, a, b) => `"${unquote(a)}/${unquote(b)}"`);
  return scriptDir ? joined.replace(/\$\(\s*dirname\s+"?\$(?:0|\{?BASH_SOURCE(?:\[0\])?\}?)"?\s*\)/g, () => scriptDir) : joined;
}

const oneLine = (m: string) => m.replace(/\s*\r?\n\s*/g, ' ');

/** The simple commands of a text, the ones inside `{ }`, `( )` and `$( )` included. */
function commandsOf(text: string, nested = true): string[] {
  const joined = text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+`\n[ \t]*/g, ' ')
    .replace(/[@=]\([^()]*\)/g, oneLine)
    .replace(/@\{[^{}]*\}/g, (m) => oneLine(m).replace(/;/g, ','));
  const out: string[] = [];
  for (const seg of splitCommands(joined)) {
    out.push(seg);
    // Python's brackets are calls and tuples, not commands; a comment's are prose.
    if (!nested || seg.trimStart().startsWith('#')) continue;
    let quote = '';
    for (let i = 0; i < seg.length; i++) {
      const c = seg[i];
      const before = seg[i - 1] ?? '';
      // `$( )` runs inside double quotes too.
      const subshell = c === '(' && before === '$' && quote !== "'";
      if (!subshell && quote) {
        if (c === quote) quote = '';
        continue;
      }
      if (c === '#' && /\s/.test(before)) break;
      if (c === '"' || c === "'") quote = c;
      const opens = subshell || (c === '{' && !/[$@\w]/.test(before)) || (c === '(' && !/[@\w]/.test(before));
      const inner = opens ? seg.slice(i + 1).trim() : '';
      // A quoted word in brackets is a value (`Get-Item ("ffu.exe")`), not a command.
      if (inner && !/^["']/.test(inner)) out.push(inner.replace(/[)}\s]+$/, ''));
    }
  }
  return out;
}

/** A .ps1's param() block taken out of its text, with each parameter set to the caller's value, else its default. */
function bindParams(text: string, args: string[], vars: Vars): string {
  args.forEach((a, i) => vars.set(String(i + 1), a));
  vars.set('args', args.join(' '));
  const start = /^[ \t]*param\s*\(/im.exec(text);
  if (!start) return text;
  let end = start.index + start[0].length;
  for (let depth = 1; end < text.length && depth > 0; end++) depth += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0;
  const block = text.slice(start.index + start[0].length, end - 1).replace(/#.*$/gm, '');
  const names: string[] = [];
  for (const m of block.matchAll(/\$(\w+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s,)]+))?/g)) {
    if (/^(?:true|false|null)$/i.test(m[1])) continue;
    const name = m[1].toLowerCase();
    names.push(name);
    vars.delete(name);
    if (m[2] !== undefined) vars.set(name, unquote(m[2]));
  }
  const free = new Set(names);
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const named = /^-([a-z]\w*)(?::(.*))?$/i.exec(args[i]);
    const asked = named?.[1].toLowerCase() ?? '';
    const name = named ? (names.find((n) => n === asked) ?? names.find((n) => n.startsWith(asked))) : undefined;
    if (!named || !name) {
      positional.push(args[i]);
      continue;
    }
    free.delete(name);
    const next = args[i + 1];
    if (named[2]) vars.set(name, named[2]);
    else if (next === undefined || /^-[a-z]/i.test(next)) vars.set(name, 'True');
    else vars.set(name, args[++i]);
  }
  [...free].forEach((name, i) => i < positional.length && vars.set(name, positional[i]));
  return text.slice(0, start.index) + text.slice(end);
}

const PS_ASSIGN = /^(?:\[[\w.[\]]+\]\s*)?\$(?:\w+:)?(\w+)\s*(\+?)=(?!=)\s*([\s\S]*)$/;
const SET_ASSIGN = /^set\s+"?(\w+)=([^"]*)"?$/i;
const SH_ARRAY = /^(?:\w+\s+)?([A-Za-z_]\w*)(\+?)=\(([^()]*)\)$/;
const START_PROCESS = /^(?:start-process|saps|start)$/i;
/** Start-Process's own parameters, which end its argument list. */
const START_PARAM = /\s-(?:FilePath|WindowStyle|PassThru|Wait|NoNewWindow|RedirectStandard\w+|WorkingDirectory|Verb|Credential|Environment|UseNewEnvironment|LoadUserProfile|ErrorAction)\b/i;
/** PowerShell that starts a process without naming it as a command. */
const PS_CODE_START = /Diagnostics\.Process\]::Start|ProcessStartInfo|\.FileName\s*=|Win32_Process|^schtasks\b|^Register-ScheduledTask\b|New-ScheduledTaskAction\b/i;
/** Python or Node code that starts a process. */
const CODE_START = /\bsubprocess\b|\bPopen\b|\bos\.(?:system|startfile|exec\w*|spawn\w*)|\bchild_process\b|\bspawn(?:Sync)?\(|\bexec(?:File)?(?:Sync)?\(|\bBun\.spawn/;
const PS_OPERATOR = /^-[ci]?(?:not)?(?:match|like|eq|ne|gt|lt|ge|le|contains|in|replace|split|join|is|as)$/i;

/** `Start-Process -FilePath X -ArgumentList A,B` as the words it runs, or undefined when it names no program. */
function startProcessWords(seg: string, vars: Vars, env: Env): string[] | undefined {
  const all = ` ${seg.replace(/^\s*\S+\s*/, '')}`;
  const word = `("[^"]*"|'[^']*'|[^\\s,]+)`;
  const list = /\s-Arg\w*[\s:]+([\s\S]*)$/i.exec(all);
  let args = '';
  let own = all;
  if (list) {
    const after = ` ${list[1]}`;
    const next = START_PARAM.exec(after);
    args = next ? after.slice(0, next.index) : after;
    own = all.slice(0, list.index) + (next ? after.slice(next.index) : '');
  }
  let exe = new RegExp(`\\s-F\\w*[\\s:]+${word}`, 'i').exec(own)?.[1];
  if (!exe) {
    // Positional: Start-Process X A,B, with the switches and the parameters that take a value taken out.
    const bare = own
      .replace(new RegExp(`\\s-(?:WindowStyle|RedirectStandard\\w+|WorkingDirectory|Verb|Credential|Environment|ErrorAction)[\\s:]+${word}`, 'gi'), '')
      .replace(/\s-(?:PassThru|Wait|NoNewWindow|UseNewEnvironment|LoadUserProfile)\b/gi, '');
    const m = new RegExp(`^\\s*${word}([\\s\\S]*)$`).exec(bare);
    exe = m?.[1];
    if (m && !list) args = m[2];
  }
  if (!exe) return undefined;
  if (exe.startsWith('@')) {
    // Splatted: Start-Process @params.
    const filled = fill(all, vars, env);
    const client = clientExeIn(filled);
    return client ? [client, ...flat(filled).split(' ')] : undefined;
  }
  return [fill(unquote(exe), vars, env), ...flat(fill(args, vars, env)).split(' ').filter(Boolean)];
}

interface ScanOptions {
  cwd?: string;
  env?: Env;
  readFile: (p: string) => string | undefined;
  /** Files the command itself writes with `cat > x <<EOF`, by base name: they are not on disk yet. */
  written: ReadonlyMap<string, string>;
  /** The script being read, and the arguments it was given. */
  file?: string;
  args?: string[];
}

interface ScannedCommand {
  seg: string;
  words: string[];
  /** The command flattened with its variables filled in: what the markers are read on. */
  own: string;
  cwd?: string;
  vars: Vars;
}

/** Every command of a text, each with its variables as they stand there. */
function readCommands(source: string, o: ScanOptions, vars: Vars): ScannedCommand[] {
  const scriptDir = o.file ? path.dirname(o.file) : undefined;
  if (scriptDir) vars.set('psscriptroot', scriptDir);
  const text = foldPaths(o.args ? bindParams(source, o.args, vars) : source, scriptDir);
  let cwd = o.cwd;
  const commands: ScannedCommand[] = [];
  for (const raw of commandsOf(text, !(o.file && CODE_EXT.test(o.file)))) {
    let seg = raw.trim().replace(/^&\s*(?=["'$\w.])/, '');
    if (!seg || seg.startsWith('#')) continue;
    const own = flat(fill(seg, vars, o.env));

    const set = SET_ASSIGN.exec(seg);
    const array = set ? null : SH_ARRAY.exec(seg);
    const ps = set || array ? null : PS_ASSIGN.exec(seg);
    if (set) vars.set(set[1].toLowerCase(), fill(set[2], vars, o.env));
    if (array) {
      const key = array[1].toLowerCase();
      vars.set(key, `${array[2] ? `${vars.get(key) ?? ''} ` : ''}${flat(fill(array[3], vars, o.env))}`);
    }
    const rhs = ps?.[3].trim() ?? '';
    if (ps) {
      const key = ps[1].toLowerCase();
      const filled = fill(rhs, vars, o.env);
      if (START_PROCESS.test(rhs.split(/\s/)[0])) vars.delete(key); // a process object, not a path
      else {
        const value = /^("[^"]*"|'[^']*')$/.test(rhs) ? unquote(filled) : (!/^[@"']/.test(rhs) && clientExeIn(filled)) || flat(filled);
        vars.set(key, ps[2] ? `${vars.get(key) ?? ''} ${value}` : value);
      }
    }
    if (set || array || (ps && /^(?:["'@$\d]|$)/.test(rhs))) {
      commands.push({ seg: '', words: [], own, cwd, vars });
      continue;
    }
    if (ps) seg = rhs;

    // Shell assignments before the command (`EXE=/tmp/w9761/bin/ffu-w9761-main.exe`, `export EXE=...`).
    let tokens = tokenize(seg);
    let idx = /^(?:export|local|readonly|declare)$/.test(tokens[0] ?? '') ? 1 : 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      const eq = tokens[idx].indexOf('=');
      vars.set(tokens[idx].slice(0, eq).toLowerCase(), fill(unquote(tokens[idx].slice(eq + 1)), vars, o.env));
      idx++;
    }
    tokens = tokens.slice(idx);
    // `start` is Start-Process in PowerShell and a launcher in cmd and Git Bash, which have no -FilePath.
    const starts = START_PROCESS.test(tokens[0] ?? '') && (tokens[0].toLowerCase() !== 'start' || /\s-(?:FilePath|Arg)/i.test(seg));
    const words = (starts ? startProcessWords(seg, vars, o.env) : undefined) ?? tokens.map((w) => fill(w, vars, o.env));

    if (/^(?:cd|pushd|set-location|push-location|sl|chdir)$/i.test(words[0] ?? '')) {
      const to = words.slice(1).find((w) => !w.startsWith('-') && !/^\/d$/i.test(w));
      cwd = (to && resolvePaths(to, cwd, o.env).pop()) || cwd;
    }
    commands.push({ seg, words, own, cwd, vars: new Map(vars) });
  }
  return commands;
}

/** The index of the program word, past launchers, env assignments and `timeout [-s SIG] <dur>`, and the last launcher. */
function programAt(words: string[]): { at: number; launcher: string } {
  let underTimeout = false;
  let launcher = '';
  for (let i = 0; i < words.length; i++) {
    const w = unquote(words[i]);
    const lower = w.toLowerCase();
    if (!w) continue;
    if (LAUNCHERS.has(lower) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      launcher = lower;
      continue;
    }
    if (/^g?timeout(?:\.exe)?$/.test(lower)) {
      underTimeout = true;
      continue;
    }
    if (underTimeout && (w.startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(w) || /^(?:SIG)?[A-Z]+$/.test(w))) continue;
    if (w.startsWith('-')) continue;
    // `cmd //c`, `start /wait`, `nice -n 10`, `start "a title" x.exe`.
    if (launcher && (/^\/{1,2}[a-z]+$/i.test(w) || /^\d+$/.test(w))) continue;
    if (launcher === 'start' && /\s/.test(w) && !clientExeIn(w)) continue;
    return { at: i, launcher };
  }
  return { at: -1, launcher };
}

function scanText(source: string, o: ScanOptions, depth: number, visited: Set<string>, out: DetectedWorkload, parentVars: Vars): void {
  if (depth > 6) return;
  const commands = readCommands(source, o, new Map(parentVars));
  // The markers are read on all commands together: a script may set FFU_VSYNC or build its argument list away from the launch.
  const uncapped = UNCAPPED_OR_TIMING_MARKER.test(commands.map((c) => c.own).join(' '));
  // `ffu-bots` and `ffu-gateway` draw nothing: their `--seconds "$S"` bound a server scenario, so only a marker written out counts, as before.
  const written = UNCAPPED_OR_TIMING_MARKER.test(source.replace(/\$/g, '?'));
  const client = (exe: string, marked = uncapped) => {
    const bare = exe.replace(/[\\/]+$/, '');
    const base = (bare.split(/[\\/]/).pop() ?? bare).toLowerCase();
    const game = PLAYER_BINARY.test(bare);
    out.gpuLaunch ??= game ? `a game player launch (\`${base}\`)` : `an FFU client launch (\`${base}\`)`;
    if (/^ffu-(?:bots|gateway)(?:\.exe)?$/.test(base) ? written : marked) out.loadOrUncapped ??= game ? `an uncapped/timing game player run (\`${base}\`)` : `an uncapped/frame-rate FFU client run (\`${base}\`)`;
  };

  // Python and Node code names the program in a list or a string, not as a command.
  if (o.file && CODE_EXT.test(o.file)) {
    const exe = CODE_START.test(source) ? clientExeIn(source) : undefined;
    if (exe) client(exe, uncapped || CODE_VALUE_MARKER.test(source));
    if (JS_EXT.test(o.file)) return;
  }

  for (const c of commands) {
    const { seg, own } = c;
    if (!seg) continue;
    const inline = (code: string) => scanText(code.replace(/\\(["$`])/g, '$1'), { ...o, cwd: c.cwd, file: undefined, args: undefined }, depth + 1, visited, out, c.vars);

    if (PLAYER_SLOTS_LAUNCH.test(seg)) {
      out.gpuLaunch ??= 'a game player launch (`player_slots.py launch`)';
      if (uncapped) out.loadOrUncapped ??= 'an uncapped/timing game player run (`player_slots.py launch`)';
    }
    if (PS_CODE_START.test(seg)) {
      const exe = clientExeIn(own);
      if (exe) client(exe);
    }

    const { at, launcher } = programAt(c.words);
    if (at < 0) continue;
    const prog = unquote(c.words[at]).replace(/[\\/]+$/, '');
    const progBase = (prog.split(/[\\/]/).pop() ?? '').toLowerCase();
    const rest = c.words.slice(at + 1);
    const runner = SCRIPT_RUNNER.test(progBase);

    // 1. A Final Factory player, or an FFU client (`ffu`, `ffu.exe`, `ffu-client`, `ffu-w9761-main.exe`, ...).
    if (PLAYER_BINARY.test(prog) || isFfuClientBinary(prog)) client(prog);
    // 2. `cargo bench` or `cargo run -p ffu-client` / `--bin ffu`
    else if (progBase === 'cargo' || progBase === 'cargo.exe') {
      const sub = rest.find((x) => !x.startsWith('-') && !x.startsWith('+'))?.toLowerCase();
      if (sub === 'bench') {
        out.loadOrUncapped ??= 'a `cargo bench` benchmark run';
      } else if (sub === 'run' || sub === 'r') {
        const isClient = rest.some((x, i) => {
          const prev = i > 0 ? rest[i - 1] : '';
          return ((prev === '-p' || prev === '--package' || prev === '--bin') && /^ffu(?:-client)?$/i.test(x)) || /^(?:-p|--package|--bin)=ffu(?:-client)?$/i.test(x);
        });
        if (isClient) {
          out.gpuLaunch ??= 'an FFU client launch (`cargo run` ffu-client)';
          if (uncapped) out.loadOrUncapped ??= 'an uncapped/frame-rate FFU client run (`cargo run` ffu-client)';
        }
      }
    }
    // 3. A program the scan cannot name (`& $found --vsync off`), or a renamed one, given flags only the FFU client has.
    else if (!runner && !SCRIPT_EXT.test(prog) && (prog.startsWith('$') || /\.exe$/i.test(prog) || (/[\\/]/.test(prog) && !/^\/(?:usr|bin)\//.test(prog))) && !PS_OPERATOR.test(rest[0] ?? '') && CLIENT_ONLY_MARKER.test(own)) client(prog);
    // 4. `ffmpeg` screen capture
    else if (FFMPEG_BINARY.test(prog) && SCREEN_GRAB.test(seg)) out.gpuLaunch ??= 'a screen capture (`ffmpeg`)';
    // 5. `ffu-headless` load/bench/stress runs
    else if (progBase === 'ffu-headless' || progBase === 'ffu-headless.exe') {
      if (HEADLESS_LOAD_WORDS.test(own)) out.loadOrUncapped ??= `an FFU headless load/benchmark run (\`${progBase}\`)`;
    }
    // 6. Explicit stress tools or bench scripts
    else if (STRESS_BINARIES.has(progBase.replace(/\.exe$/, ''))) out.loadOrUncapped ??= `a load/stress tool (\`${progBase}\`)`;
    else if (BENCH_SCRIPTS.test(prog)) out.loadOrUncapped ??= `a benchmark harness (\`${progBase}\`)`;

    // 7. Code given in the command itself: `cmd /c "..."`, `iex "..."`, `pwsh -Command "..."`, `bash -c "..."`, `python -c`.
    if (/^cmd(?:\.exe)?$/.test(launcher) && /\s/.test(prog)) inline([prog, ...rest].join(' '));
    if (/^(?:iex|invoke-expression|eval)$/.test(progBase)) inline(rest.join(' '));
    if (runner) {
      const pwsh = PWSH_RUNNER.test(progBase);
      const flag = pwsh ? /^-(?:c|co\w*|e|ec|en\w*)$/i : CODE_RUNNER.test(progBase) ? /^(?:-[cep]|--eval)$/ : /^-[a-z]*c$/;
      const codeAt = rest.findIndex((w) => flag.test(w));
      const fileAt = rest.findIndex((w) => !w.startsWith('-') && SCRIPT_EXT.test(w));
      if (codeAt >= 0 && (fileAt < 0 || codeAt < fileAt)) {
        const next = rest[codeAt + 1] ?? '';
        if (CODE_RUNNER.test(progBase)) {
          const exe = CODE_START.test(next) ? clientExeIn(next) : undefined;
          if (exe) client(exe, uncapped || CODE_VALUE_MARKER.test(next));
        } else inline(!pwsh ? next : /^-e/i.test(rest[codeAt]) ? Buffer.from(next, 'base64').toString('utf16le') : rest.slice(codeAt + 1).join(' '));
        continue;
      }
      // Test runners read their files as tests, not as the command under judgement.
      if (rest.includes('--test')) continue;
    }

    // 8. Invoked scripts (`bash legs1.sh`, `sh leg.sh ... ffu-w9761-main.exe`, `./run.sh`, `python run.py`, `& $script -Exe $exe`)
    let script: string | undefined;
    let scriptArgs = rest;
    if (runner) {
      let i = rest.findIndex((w) => /^-f(?:ile)?$/i.test(w)) + 1;
      if (!i) while (i < rest.length && (rest[i].startsWith('-') || /^-(?:executionpolicy|ep|ex)$/i.test(rest[i - 1] ?? ''))) i++;
      script = rest[i];
      scriptArgs = rest.slice(i + 1);
    } else if (SCRIPT_EXT.test(prog) && (/[\\/]/.test(prog) || launcher)) script = prog;
    if (!script) continue;
    const exeArg = scriptArgs.find((w) => isGameOrFfuExeArg(w));
    const exeBase = exeArg?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    if (exeArg) {
      out.gpuLaunch ??= `a script launching \`${exeBase}\``;
      if (uncapped) out.loadOrUncapped ??= `a script running uncapped/timing \`${exeBase}\``;
    }
    if (BENCH_SCRIPTS.test(script)) {
      out.loadOrUncapped ??= `a benchmark harness (\`${path.basename(script)}\`)`;
      continue;
    }
    if (depth >= 3) continue;
    const base = script.split(/[\\/]/).pop() ?? script;
    const stored = o.written.get(base);
    const places = [...resolvePaths(script, c.cwd, o.env), ...(o.file ? resolvePaths(script, path.dirname(o.file), o.env) : [])];
    const hit = stored !== undefined ? { file: script, text: stored } : readFirst(places, o.readFile);
    if (!hit) continue;
    // The same script with other arguments is another run.
    const key = `${hit.file.replace(/\\/g, '/').toLowerCase()} ${scriptArgs.join(' ')}`;
    if (visited.has(key) || visited.size > 200) continue;
    visited.add(key);
    const child: DetectedWorkload = {};
    scanText(hit.text, { ...o, file: hit.file, cwd: c.cwd, args: scriptArgs }, depth + 1, visited, child, c.vars);
    const via = ` (via ${base})`;
    if (child.gpuLaunch) {
      out.gpuLaunch ??= child.gpuLaunch + via;
      if (uncapped) out.loadOrUncapped ??= `an uncapped/timing run${via}`;
    }
    if (child.loadOrUncapped) out.loadOrUncapped ??= child.loadOrUncapped + via;
    // Given a client and holding an uncapped flag of its own: it runs one, however it builds the command.
    else if (exeArg && isClientExePath(exeArg) && (CLIENT_ONLY_MARKER.test(flat(hit.text).replace(/\$\w*/g, '')) || CODE_VALUE_MARKER.test(hit.text))) out.loadOrUncapped ??= `an uncapped/frame-rate run of \`${exeBase}\`${via}`;
  }
}

/** A heredoc, the text before it on its line, and the rest of that line. */
const HEREDOC = /(^|\n)([^\n]*?)<<-?\s*(['"]?)(\w+)\3([^\n]*)\n([\s\S]*?)\n[ \t]*\4[ \t]*(?=\n|\)|$)/g;

/**
 * The command without the text it only stores: a commit message, and a file written with `cat > x <<EOF`, which is read
 * as a script only if the command goes on to run it. A heredoc piped into a shell stays.
 */
function takeStoredText(cmd: string, written: Map<string, string>): string {
  const out = cmd.replace(HEREDOC, (m, lead: string, before: string, _q: string, delim: string, after: string, body: string) => {
    if (after.includes('|')) return m;
    const line = `${before} ${after}`;
    const target = /\b(?:cat|tee)\b/.test(before) ? /(?:>{1,2}|\btee\s+(?:-a\s+)?)\s*("[^"]+"|'[^']+'|[^\s<>&;|]+)/.exec(line)?.[1] : undefined;
    if (target) written.set(unquote(target).split(/[\\/]/).pop() ?? '', body);
    else if (!/(?:^|&&|;)\s*(?:git|gh|ff-pr)\s/.test(before)) return m;
    return `${lead}${before}${after}`;
  });
  return HEREDOC_LEFT.test(out) ? out : withoutTextArgs(out);
}
const HEREDOC_LEFT = /\b(?:cat|tee)\b[^\n]*<</;

/** Detect game/FFU GPU launches and uncapped/load/bench runs in a shell command and its invoked scripts. */
export function detectWorkload(
  cmd: string,
  o: { platform?: NodeJS.Platform; cwd?: string; env?: Record<string, string | undefined>; readFile?: (p: string) => string | undefined } = {},
): DetectedWorkload {
  const readFile =
    o.readFile ??
    ((p: string) => {
      try {
        return fs.readFileSync(p, 'utf8');
      } catch {
        return undefined;
      }
    });
  const out: DetectedWorkload = {};
  const env = Object.fromEntries(Object.entries(o.env ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const written = new Map<string, string>();
  scanText(takeStoredText(cmd, written), { cwd: o.cwd, env, readFile, written }, 0, new Set(), out, new Map());
  return out;
}

const SCALE_GUIDANCE =
  'Measure on a permitted computer instead (call mcp__machine__timed_place or hand back to your orchestrator to move the run) and scale the numbers for this machine, labeling scaled numbers as estimates.';

/**
 * w9771: PreToolUse shell check for `noGpuWork`, `noLoadTests`, and post-refusal unticketed runs.
 * Returns a refusal string, or undefined when the command is allowed.
 */
export function checkWorkBarsLaunch(
  cmd: string,
  o: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    workBars?: () => WorkBars | undefined;
    benchRefusal?: () => BenchRefusalMark | undefined;
    ownHold?: () => string | undefined;
    readFile?: (p: string) => string | undefined;
  },
): string | undefined {
  const bars = o.workBars?.();
  const refusal = o.benchRefusal?.();
  if (!bars?.noGpuWork && !bars?.noLoadTests && !refusal) return undefined;

  const workload = detectWorkload(cmd, { cwd: o.cwd, env: o.env, readFile: o.readFile });
  if (!workload.gpuLaunch && !workload.loadOrUncapped) return undefined;

  if (bars?.noGpuWork && workload.gpuLaunch) {
    return `Refused (w9771): this machine has noGpuWork ON (${bars.noGpuWork}). ${workload.gpuLaunch[0].toUpperCase()}${workload.gpuLaunch.slice(1)} cannot run here, even when the brief names this machine. ${SCALE_GUIDANCE}`;
  }
  if (bars?.noLoadTests && workload.loadOrUncapped) {
    return `Refused (w9771): this machine has noLoadTests ON (${bars.noLoadTests}). ${workload.loadOrUncapped[0].toUpperCase()}${workload.loadOrUncapped.slice(1)} cannot run here, even when the brief names this machine. ${SCALE_GUIDANCE}`;
  }
  if (refusal && !o.ownHold?.()) {
    const what = workload.loadOrUncapped ?? workload.gpuLaunch!;
    return `Refused (w9771): this session's exclusive bench lock was refused on this machine (${refusal.reason}), so ${what} cannot run unticketed here — do not strip or bypass the bench lock. ${SCALE_GUIDANCE}`;
  }
  return undefined;
}

const SHELL_TOOL = /^(?:Bash|PowerShell|Monitor|run_command|run_shell_command|shell|shell_command|local_shell|exec_command|unified_exec)$/;

/**
 * w10789: the command a tool call runs in a shell, whichever provider's tool it is: Claude Code's Bash, PowerShell and
 * Monitor, agy's run_command (agyQuery names it Bash; its own name and CommandLine are read too), and Codex's shell tools
 * (a string or an argv array). Undefined for a tool that runs no shell command.
 */
export function shellCommandOf(tool: string, args: Record<string, unknown>): string | undefined {
  if (!SHELL_TOOL.test(tool)) return undefined;
  const c = args.command ?? args.CommandLine ?? args.cmd;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return undefined;
  const words = c.map(String);
  // ["bash", "-lc", "<code>"]: the code is the command.
  const code = words.findIndex((w) => /^-(?:l?c|command)$/i.test(w));
  if (code > 0) return words.slice(code + 1).join(' ');
  return words.map((w) => (/^[\w./\\:=-]+$/.test(w) ? w : `"${w.replace(/"/g, '\\"')}"`)).join(' ');
}
