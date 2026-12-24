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
 * w11053 (2026-12-24): a worker (a67ec65c, beast) started about 30 client runs with `cd /tmp; bash go.sh ...` while the same
 * script by its full path was refused: only `/tmp/x` was mapped to the worker's temp folder, not `/tmp` itself, so the
 * script was not found, and a script not found passed. A script is now found however it is called: in any folder the
 * command enters, with no extension, on stdin, through a pipe, a wrapper (`xargs`, `flock`, `env -C`) or a copy the command makes.
 *   - A script that still cannot be read is refused only when the command gives it a client or flags only the client has.
 *     Refusing every unreadable script would stop ordinary work such as `cd "$FFU_DIR"; bash scripts/hashcheck.sh`.
 *   - `--vsync off --frame-cap <n>` with n up to 60 is held to that rate, and a connected `--clip` sleeps to each frame's
 *     time, so neither is a load test. A cap without `--vsync off` holds nothing: the client paces only with it off.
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
  'ffu-agent',
  'ffu-directory',
  'ffu-ledger',
  'ffu-mcp',
  'ffu-oracle',
  'ffu-updater',
]);

/** Matches the FFU client binary (`ffu`, `ffu.exe`, `ffu-client`, `ffu-w9761-main.exe`, etc.), excluding non-GPU CLI tools. */
export function isFfuClientBinary(word: string): boolean {
  const bare = word.replace(/^["']|["']$/g, '').replace(/[\\/]+$/, '');
  const base = bare.split(/[\\/]/).pop() ?? '';
  if (!/^ffu(?:[-_.][a-z0-9_.-]+)?(?:\.exe)?$/i.test(base)) return false;
  // A variable (`ffu_test_jobs`), a mktemp template (`ffu-frame-times-XXXXXX`) or a build's side file (`ffu.d`, `ffu.pdb`).
  if (/^ffu_[^.]*$|x{6}$|\.(?:d|pdb|rs|toml|json|txt|log|zip|sha256)$/i.test(base)) return false;
  // A crate's test program is the crate's name and a hash (`ffu_headless-e37112dce51240f5.exe`).
  const stem = base.replace(/\.exe$/i, '').toLowerCase().replace(/^(ffu_\w+)-[0-9a-f]{16}$/, (_, crate: string) => crate.replace(/_/g, '-'));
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
/** The markers a cap answers for: with the rate held, vertical sync is off on purpose and a duration only ends the run. */
const HELD_MARKER = /--vsync(?:=|\s+)off\b|--seconds(?:=|\s+)(?:\d[\d.]*|\$\S*)/gi;
/** The highest rate a run may be held to and still be no load test. */
const HELD_FPS = 60;

/** Whether a launch, flattened, is held to HELD_FPS: by the client's cap, or as a connected clip, which paces itself. */
function isHeld(own: string): boolean {
  const upTo = (flag: string) => [...own.matchAll(new RegExp(`--${flag}(?:=|\\s+)(\\S+)`, 'gi'))].map((m) => /^\d+(?:\.\d+)?$/.test(m[1]) && Number(m[1]) > 0 && Number(m[1]) <= HELD_FPS);
  // The --world window reads no cap, and a clip of a local game is drawn as fast as it can be.
  if (/--world\b/.test(own)) return false;
  if (/--clip\b/.test(own)) return /--connect\b/.test(own) && upTo('fps').every(Boolean);
  const caps = upTo('frame-cap');
  return caps.length > 0 && caps.every(Boolean) && /--vsync(?:=|\s+)off\b/i.test(own);
}
/** Frame timing set in the environment, which reaches a launch from any command before it. */
const ENV_MARKER = /\bFFU_FRAME_TRACE\b|\bFFU_VSYNC\s*=\s*0\b|\bFFU_PRESENT_MODE\s*=\s*immediate\b/i;
const withoutHeld = (own: string) => (isHeld(own) ? own.replace(HELD_MARKER, ' ') : own);

/** Flags only the FFU client has: they name a client launch whose program word cannot be read. */
const CLIENT_ONLY_MARKER = /--(?:vsync|frame-cap)(?:=|\s+)(?:off\b|\$)/i;
/** What only a client launch is given: with it, a script that cannot be read is taken for one. */
const CLIENT_ARGS = /--(?:headless-window|ui-script|frame-cap|vsync|uncapped)\b|\.ffs\b/i;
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
/** What one text was found to run, and whether a client it starts is not held to a rate (isHeld). */
interface Found extends DetectedWorkload {
  loose?: boolean;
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
/** Variables that count their changes, so commands between two changes share one copy of them. */
class Scope extends Map<string, string> {
  changes = 0;
  override set(key: string, value: string): this {
    this.changes++;
    return super.set(key, value);
  }
  override delete(key: string): boolean {
    this.changes++;
    return super.delete(key);
  }
}

/** Where a path whose variables are filled in lies, in the spellings Git Bash and Windows give it. */
function resolvePaths(p: string, dirs: readonly string[], env: Env, platform: NodeJS.Platform): string[] {
  if (!p || /[$`]/.test(p)) return [];
  const windows = platform === 'win32';
  const { join } = windows ? path.win32 : path.posix;
  const home = p.startsWith('~') ? (env?.home ?? env?.userprofile) : undefined;
  // A PowerShell script's `.\x.ps1` is read on any OS.
  const full = (home ? home + p.slice(1) : p).replace(/\\/g, '/');
  const norm = windows ? full.replace(/^\/(?:cygdrive\/)?([a-zA-Z])(?=\/|$)/, '$1:').replace(/^([a-zA-Z]:)$/, '$1/') : full;
  const tmp = env?.tmpdir || env?.temp || env?.tmp;
  // Git Bash on Windows maps `/tmp`, the folder itself included, to the worker's temp folder.
  if (/^\/tmp(?=\/|$)/.test(norm) && tmp) {
    const mapped = join(tmp, norm.slice('/tmp'.length));
    return windows ? [mapped, norm] : [norm, mapped];
  }
  if (/^[a-zA-Z]:\//.test(norm) || norm.startsWith('/')) return [norm];
  return dirs.map((d) => join(d, norm));
}

const SCRIPT_EXT = /\.(?:sh|bash|zsh|py|ps1|cmd|bat|m?js|ts)$/i;
/** Programs that only read, name or copy what follows: a script after them is not run. */
const READERS = /^(?:echo|printf|cat|grep|egrep|rg|sed|awk|head|tail|less|wc|ls|dir|cp|mv|rm|ln|touch|mkdir|chmod|chown|stat|file|diff|cmp|sort|uniq|cut|tr|tee|test|\[+|which|where|type|command|man|git|gh|ff-pr|kill|pkill|pgrep|killall|taskkill|tasklist|ps|wait|trap|export|set|unset|alias|shellcheck|shfmt|write-\w+|get-\w+|select-\w+|test-\w+|remove-\w+|copy-\w+|move-\w+|set-\w+|add-\w+|out-\w+|stop-\w+|gc|gci|ssh|scp|rsync|curl|docker)(?:\.exe)?$/;
/** Programs that run the command given after their own options. */
const WRAPPERS = /^(?:xargs|parallel|flock|find|strace|ltrace|gdb|lldb|watch|script|unbuffer|taskset|chrt|uv|uvx|npx|poetry|busybox|wsl|doas|systemd-run|numactl|prlimit|arch|forfiles|start-job|start-threadjob|conhost|mintty|runas|renderdoccmd)(?:\.exe)?$/;
/** Programs that print text a pipe may hand to a shell. */
const PRINTERS = /^(?:cat|sed|awk|grep|head|tail|tr|envsubst|echo|printf|tee|get-content|gc|type|write-output)(?:\.exe)?$/;
/** Code that is the text of a file: `$(cat x.sh)`, `(Get-Content x.ps1 -Raw)`. */
const FILE_TEXT = /^\W*(?:(?:cat|sed|awk|grep|head|tail|tr|envsubst|get-content|gc|type)\s|(?:System\.)?IO\.File\]?::ReadAll)|\[scriptblock\]::Create\(|<\(/i;
/** An interpreter's option whose value is the next word. */
const VALUE_OPTION = {
  shell: /^(?:[-+][a-z]*o|--rcfile|--init-file)$/i,
  pwsh: /^-(?:ex\w*|ep|wo\w*|wd|w|wi\w*|config\w*|settings\w*|custom\w*|v\w*|in\w*|o\w*)$/i,
  code: /^(?:-[WXrC]|--require|--import|--loader|--experimental-loader|--env-file|--conditions)$/,
};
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

/** `(Join-Path A B)`, `$(dirname "$0")`, `$(cygpath -m "$X")`, `$(pwd)` and `%~dp0` as the path they give. */
function foldPaths(text: string, scriptDir: string | undefined): string {
  let out = text
    .replace(/`((?:bash|sh|zsh|source|cat|cygpath|pwd|dirname|realpath|readlink|\.{0,2}\/)[^`\n]*)`/g, (_m, code) => `$(${code})`)
    .replace(/\(?\bJoin-Path\s+(?:-Path\s+)?("[^"]*"|'[^']*'|[^\s()]+)\s+(?:-ChildPath\s+)?("[^"]*"|'[^']*'|[^\s()]+)[ \t]*\)?/gi, (_m, a, b) => `"${unquote(a)}/${unquote(b)}"`);
  if (scriptDir) {
    out = out
      .replace(/\$\(\s*dirname\s+(?:--\s+)?"?\$(?:0|\{?BASH_SOURCE(?:\[0\])?\}?)"?\s*\)|\$\{(?:0|BASH_SOURCE(?:\[0\])?)%\/\*\}/g, () => scriptDir)
      .replace(/\(?\bSplit-Path\s+(?:-Parent\s+|-Path\s+)*\$(?:PSCommandPath|MyInvocation\.MyCommand\.(?:Path|Definition))(?:\s+-Parent)?[ \t]*\)?/gi, () => `"${scriptDir}"`)
      .replace(/%~dp0/gi, () => `${scriptDir}/`);
  }
  // `$(...)` around a path, inside double quotes or on its own.
  const path1 = (full: string, at: number, inner: string) => {
    const line = full.slice(full.lastIndexOf('\n', at - 1) + 1, at).replace(/\\./g, '');
    return (line.split('"').length - 1) % 2 ? unquote(inner) : `"${unquote(inner)}"`;
  };
  return out
    .replace(/\$\(\s*pwd(?:\s+-\w)?\s*\)/g, '$PWD')
    .replace(/\$\(\s*(?:cygpath|realpath|readlink|wslpath|Resolve-Path|Convert-Path)(?:\s+-{1,2}[\w-]+)*\s+("[^"]*"|'[^']*'|[^\s()]+)\s*\)/gi, (_m, inner, at, full) => path1(full, at, inner))
    .replace(/\$\(\s*cd\s+("[^"]*"|'[^']*'|[^\s()]+)\s*(?:>\s*\/dev\/null\s*)?&&\s*(?:pwd(?:\s+-\w)?|\$PWD)\s*\)/g, (_m, inner, at, full) => path1(full, at, inner));
}

/** What a command that reads the one before it through a pipe starts with. */
const PIPED = '\u0001';
const oneLine = (m: string) => m.replace(/\s*\r?\n\s*/g, ' ');

/** A shell or PowerShell text without its comments: `# see nightly.sh; ffu PR 12's run` starts nothing. */
function withoutComments(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*#(?!!)/.test(line)) return '';
      const at = line.search(/\s#\s/);
      const before = line.slice(0, Math.max(at, 0));
      return at > 0 && count(before, /"/g) % 2 === 0 && count(before, /'/g) % 2 === 0 ? before : line;
    })
    .join('\n');
}

/** The simple commands of a text, the ones inside `{ }`, `( )` and `$( )` included. */
function commandsOf(text: string, nested = true): string[] {
  const joined = text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+`\n[ \t]*/g, ' ')
    .replace(/[@=]\([^()]*\)/g, oneLine)
    .replace(/@\{[^{}]*\}/g, (m) => oneLine(m).replace(/;/g, ','));
  const out: string[] = [];
  for (const seg of splitCommands(joined, PIPED)) {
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
  platform: NodeJS.Platform;
  /** The folders a relative path is looked for in: where the shell stands first, then every other it has stood in. */
  dirs: readonly string[];
  env?: Env;
  readFile: (p: string) => string | undefined;
  /** What is left of the work one check may do, shared by every script it follows. */
  budget: { commands: number };
  /** Files the command itself makes (`cat > x <<EOF`, `cp`, `sed`, `echo >`), by base name: they are not on disk yet. */
  written: Map<string, string>;
  /** Whether the text is cmd's, which runs `go` as go.cmd. */
  cmd?: boolean;
  /** The script being read, and the arguments it was given. */
  file?: string;
  args?: string[];
}

interface ScannedCommand {
  seg: string;
  /** It reads the output of the command before it. */
  piped?: boolean;
  words: string[];
  /** The command flattened with its variables filled in: what the markers are read on. */
  own: string;
  dirs: readonly string[];
  vars: Vars;
}

const baseOf = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p;
const count = (text: string, chars: RegExp) => text.match(chars)?.length ?? 0;

/** A script by the name a command gives it: one the command itself makes, else one on disk; in cmd and PowerShell `go` is go.cmd. */
function findScript(name: string, dirs: readonly string[], o: ScanOptions): { file: string; text: string } | undefined {
  const names = SCRIPT_EXT.test(name) ? [name] : [name, ...['.ps1', '.cmd', '.bat'].map((e) => name + e)];
  for (const n of names) {
    const stored = o.written.get(baseOf(n));
    const hit = stored !== undefined ? { file: n, text: stored } : readFirst(resolvePaths(n, dirs, o.env, o.platform), o.readFile);
    if (!hit || hit.text.includes('\0')) continue;
    // A script with no extension names its language on its first line.
    const lang = SCRIPT_EXT.test(n) ? '' : (/^#!.*\b(?:(python)|(node|bun|deno))/.exec(hit.text) ?? []);
    return { file: hit.file + (lang[1] ? '.py' : lang[2] ? '.js' : ''), text: hit.text };
  }
  return undefined;
}

/** Words with their redirections taken out: the files written to and read from. */
function redirects(words: string[]): { args: string[]; to: string[]; append: boolean; from: string[] } {
  const r = { args: [] as string[], to: [] as string[], append: false, from: [] as string[] };
  for (let i = 0; i < words.length; i++) {
    const m = /^[\d&]?(>{1,2}|<)(?![<(&])\|?(\S*)$/.exec(words[i]);
    if (!m) {
      r.args.push(words[i]);
      continue;
    }
    const file = unquote(m[2] || (words[++i] ?? ''));
    if (m[1] === '<') r.from.push(file);
    else if (!/^[2-9]/.test(words[i]) && file) r.to.push(file);
    if (m[1] === '>>') r.append = true;
  }
  return r;
}

/** `sed`'s substitutions applied to a text; its other commands leave it as it is. */
function sedText(words: string[], text: string): string {
  const given = words.flatMap((w, i) => (/^(?:-e|--expression)$/.test(words[i - 1] ?? '') ? [w] : []));
  let out = text;
  for (const code of given.length ? given : words.filter((w) => !w.startsWith('-')).slice(0, 1)) {
    for (const m of code.matchAll(/(?:^|[;\s\d/$])s([/|#,@!~%])((?:\\.|(?!\1).)*)\1((?:\\.|(?!\1).)*)\1([gI\d]*)/g)) {
      const plain = words.some((w) => /^-[a-z]*[Er]/.test(w)) ? m[2] : m[2].replace(/\\?[+?(){}|]/g, (c) => (c.length > 1 ? c[1] : `\\${c}`));
      try {
        out = out.replace(new RegExp(plain, m[4].includes('g') ? 'gm' : 'm'), () => m[3].replace(/\\(.)/g, '$1'));
      } catch {
        // Not an expression JavaScript reads: the text stays.
      }
    }
  }
  return out;
}

/** Every command of a text, each with its variables as they stand there. */
function readCommands(source: string, o: ScanOptions, vars: Scope, nested = 0): ScannedCommand[] {
  const scriptDir = o.file ? path.dirname(o.file) : undefined;
  if (scriptDir) vars.set('psscriptroot', scriptDir);
  const text = foldPaths(o.args ? bindParams(source, o.args, vars) : source, scriptDir);
  let dirs = o.dirs;
  let copy: Vars = new Map(vars);
  let copied = vars.changes;
  const varsNow = () => {
    if (copied !== vars.changes) copy = new Map(vars);
    copied = vars.changes;
    return copy;
  };
  const stand = () => {
    if (!dirs[0]) return;
    vars.set('pwd', dirs[0]);
    vars.set('cd', dirs[0]);
  };
  stand();
  const commands: ScannedCommand[] = [];
  for (const raw of commandsOf(o.cmd ? text : withoutComments(text), !(o.file && CODE_EXT.test(o.file)))) {
    const piped = raw.startsWith(PIPED);
    let seg = raw.replace(PIPED, '').trim().replace(/^[&@]\s*(?=["'$\w.])/, '');
    // The end of a group that opened in an earlier command: `(cd /tmp && bash go.sh)`.
    while (/[)}]$/.test(seg) && count(seg, /[)}]/g) > count(seg, /[({]/g)) seg = seg.slice(0, -1).trimEnd();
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
      commands.push({ seg: '', words: [], own, dirs, vars });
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
    // Code that changes folder reads `$PWD` and `%CD%` after it does (`cmd /c "cd /d X && %CD%\\go.cmd"`).
    const moved = () => new Map([...vars].filter(([name]) => name !== 'pwd' && name !== 'cd'));
    const all = tokens.map((w) => fill(w, /\s/.test(w) && /\b(?:cd|chdir|pushd|Set-Location)\s/i.test(w) ? moved() : vars, o.env));
    const words = (starts ? startProcessWords(seg, vars, o.env) : undefined) ?? all;

    // `for s in a.sh b.sh`: the loop's variable is each of them in turn, kept as one list of words.
    if (/^for(?:each)?$/i.test(words[0] ?? '') && words[2] === 'in' && words.slice(3).some((w) => SCRIPT_EXT.test(w) || isClientExePath(w))) vars.set(words[1].toLowerCase(), words.slice(3).join(' '));

    if (/^(?:cd|pushd|set-location|push-location|sl|chdir)$/i.test(words[0] ?? '')) {
      const to = words.slice(1).find((w) => !w.startsWith('-') && !/^\/d$/i.test(w));
      if (dirs[0]) vars.set('oldpwd', dirs[0]);
      if (to) dirs = [...new Set([...resolvePaths(to, dirs.slice(0, 1), o.env, o.platform), ...dirs])];
      stand();
    }
    // `. env.sh` sets its variables and its folder here.
    if (/^(?:source|\.)$/.test(words[0] ?? '') && words[1] && nested < 4) {
      const hit = findScript(words[1], dirs, o);
      const last = hit && !CODE_EXT.test(hit.file) ? readCommands(hit.text, { ...o, dirs, file: hit.file, args: undefined }, vars, nested + 1).pop() : undefined;
      if (last) dirs = last.dirs;
      if (scriptDir) vars.set('psscriptroot', scriptDir);
    }
    // The folder one command is given for itself: `env -C`, `Start-Process -WorkingDirectory`, `start /D`.
    const own1 = all.flatMap((w, i) => (/^(?:-C|--chdir|--directory|-wd|-wo\w*|\/D)$/i.test(w) ? [all[i + 1] ?? ''] : (/^--(?:chdir|directory)=(.+)$/.exec(w)?.slice(1) ?? [])));
    const at = own1.flatMap((w) => resolvePaths(w, dirs.slice(0, 1), o.env, o.platform));
    commands.push({ seg, piped, words, own, dirs: at.length ? [...at, ...dirs] : dirs, vars: varsNow() });
  }
  return commands;
}

/** A launcher's option whose value is the next word. */
const LAUNCHER_VALUE: Record<string, RegExp | undefined> = {
  env: /^(?:-C|--chdir|-u|--unset)$/,
  sudo: /^-[ugCDhp]$/,
  exec: /^-a$/,
  time: /^-[fo]$/,
  start: /^\/D$/i,
  'xvfb-run': /^-[nsfe]$/,
};

/** The index of the program word, past launchers, env assignments and `timeout [-s SIG] <dur>`, and the last launcher. */
function programAt(words: string[]): { at: number; launcher: string } {
  let underTimeout = false;
  let launcher = '';
  for (let i = 0; i < words.length; i++) {
    const w = unquote(words[i]);
    const lower = w.replace(/^.*[\\/](?:bin|system32)[\\/](?=[^\\/]+$)/i, '').toLowerCase();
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
    if (launcher && LAUNCHER_VALUE[launcher]?.test(words[i - 1] ?? '')) continue;
    // `cmd //c`, `start /wait`, `nice -n 10`, `start "a title" x.exe`.
    if (launcher && (/^\/{1,2}[a-z]+$/i.test(w) || /^\d+$/.test(w))) continue;
    if (launcher === 'start' && /\s/.test(w) && !clientExeIn(w)) continue;
    return { at: i, launcher };
  }
  return { at: -1, launcher };
}

function scanText(source: string, o: ScanOptions, depth: number, visited: Set<string>, out: Found, parentVars: Vars): void {
  if (depth > 6 || o.budget.commands <= 0) return;
  const commands = readCommands(source, o, new Scope(parentVars));
  o.budget.commands -= commands.length;
  const everywhere = [...new Set(commands.flatMap((c) => c.dirs)), ...resolvePaths('/tmp', [], o.env, 'win32')];
  // The markers are read on all commands together: a script may set FFU_VSYNC or build its argument list away from the launch.
  const uncapped = UNCAPPED_OR_TIMING_MARKER.test(commands.map((c) => withoutHeld(c.own)).join(' '));
  const envMarked = ENV_MARKER.test(commands.map((c) => c.own).join(' '));
  /** Whether a launch with these words is a load test: one held to a rate answers only for itself and the environment. */
  const isLoad = (own: string) => (isHeld(own) ? envMarked || UNCAPPED_OR_TIMING_MARKER.test(withoutHeld(own)) : uncapped);
  // `ffu-bots` and `ffu-gateway` draw nothing: their `--seconds "$S"` bound a server scenario, so only a marker written out counts, as before.
  const written = UNCAPPED_OR_TIMING_MARKER.test(source.replace(/\$/g, '?'));
  const client = (exe: string, own: string, value = false) => {
    const bare = exe.replace(/[\\/]+$/, '');
    const base = baseOf(bare).toLowerCase();
    const game = PLAYER_BINARY.test(bare);
    const drawless = /^ffu-(?:bots|gateway)(?:\.exe)?$/.test(base);
    if (!drawless) {
      out.gpuLaunch ??= game ? `a game player launch (\`${base}\`)` : `an FFU client launch (\`${base}\`)`;
      if (!isHeld(own)) out.loose = true;
    }
    if (drawless ? written : value || isLoad(own)) out.loadOrUncapped ??= game ? `an uncapped/timing game player run (\`${base}\`)` : `an uncapped/frame-rate FFU client run (\`${base}\`)`;
  };

  // Python and Node code names the program in a list or a string, not as a command.
  if (o.file && CODE_EXT.test(o.file)) {
    const exe = CODE_START.test(source) ? clientExeIn(source) : undefined;
    if (exe) client(exe, flat(source), CODE_VALUE_MARKER.test(source));
    return;
  }

  /** Scan another text as part of this one: code in a command, or a script's. */
  const scanCode = (code: string, c: ScannedCommand, into: Found, extra: Partial<ScanOptions> = {}, vars = c.vars) =>
    scanText(code, { ...o, dirs: [...new Set([...c.dirs, ...everywhere])], file: undefined, args: undefined, ...extra }, depth + 1, visited, into, vars);

  /** The files a piece of code names that can be read, with sed's edits made to them. */
  const filesIn = (words: string[], c: ScannedCommand) => {
    const sed = words.findIndex((w) => /(?:^|[\\/(])sed$/.test(w));
    return words.flatMap((w) => {
      const name = w.replace(/^[\s"'`(<$[{]+|[\s"'`)\]};]+$/g, '');
      const text = name && !name.startsWith('-') && name.length < 400 ? (o.written.get(baseOf(name)) ?? readFirst(resolvePaths(name, [...c.dirs, ...everywhere], o.env, o.platform), o.readFile)?.text) : undefined;
      return text === undefined || text.includes('\0') ? [] : [sed >= 0 ? sedText(words.slice(sed + 1), text) : text];
    });
  };
  /** The text a command prints, as far as it can be told: a file's, what `echo` says, or what a pipe brought it. */
  const printed = (i: number): string | undefined => {
    const c = commands[i];
    if (!c?.seg) return undefined;
    const { args, from } = redirects(c.words);
    const prog = baseOf(args[0] ?? '').toLowerCase();
    if (/^(?:echo|printf|write-output)(?:\.exe)?$/.test(prog)) return args.slice(1).filter((w) => !/^-[neE]+$/.test(w)).join(' ').replace(/\\n/g, '\n').replace(/\\(["$`])/g, '$1');
    if (/^["']/.test(c.seg) && args.length === 1) return args[0];
    const files = PRINTERS.test(prog) || FILE_TEXT.test(c.seg) ? filesIn([...args, ...from], c) : [];
    if (files.length) return files.join('\n');
    const piped = c.piped ? printed(i - 1) : undefined;
    return piped !== undefined && prog === 'sed' ? sedText(args.slice(1), piped) : piped;
  };

  /** Keep the text of a script the command itself makes or edits: it runs as it then is, not as it is on disk now. */
  const keepMade = (c: ScannedCommand, i: number) => {
    const { args, to, append } = redirects(c.words);
    const prog = baseOf(args[0] ?? '').toLowerCase().replace(/\.exe$/, '');
    const files = args.slice(1).filter((w) => !w.startsWith('-') && !(o.cmd && /^\/\w$/.test(w)));
    if (/^(?:cp|mv|ln|install|copy|move|rename|ren|copy-item|move-item|rename-item|cpi|mi)$/.test(prog)) {
      const dest = files.at(-1) ?? '';
      for (const f of files.slice(0, -1)) {
        const [text] = filesIn([f], c);
        if (text === undefined) continue;
        o.written.set(baseOf(f), text);
        o.written.set(baseOf(dest), text);
      }
      return;
    }
    if (prog === 'sed' && args.some((w) => /^(?:-[a-zA-Z]*i|--in-place)/.test(w))) {
      for (const f of files) {
        const [text] = filesIn([f], c);
        if (text !== undefined) o.written.set(baseOf(f), sedText(args.slice(1), text));
      }
      return;
    }
    const setter = /^(?:set-content|add-content|out-file|sc|ac)$/.test(prog);
    const targets = prog === 'tee' || prog === 'tee-object' ? [...files, ...to] : setter ? files.slice(0, 1) : to;
    if (!targets.length) return;
    const text = setter && files.length > 1 ? files.slice(1).join(' ') : setter ? (c.piped ? printed(i - 1) : undefined) : printed(i);
    if (text === undefined) return;
    for (const t of targets) o.written.set(baseOf(t), append || /^a/.test(prog) ? `${filesIn([t], c)[0] ?? ''}\n${text}` : text);
  };

  const judge = (c: ScannedCommand, i: number): void => {
    const { seg, own } = c;
    const inline = (code: string, vars = c.vars, cmd = false) => scanCode(code.replace(/\\(["$`])/g, '$1'), c, out, { cmd }, vars);

    if (PLAYER_SLOTS_LAUNCH.test(seg)) {
      out.gpuLaunch ??= 'a game player launch (`player_slots.py launch`)';
      out.loose = true;
      if (uncapped) out.loadOrUncapped ??= 'an uncapped/timing game player run (`player_slots.py launch`)';
    }
    if (PS_CODE_START.test(seg)) {
      const exe = clientExeIn(own);
      if (exe) client(exe, own);
    }

    const { at, launcher } = programAt(c.words);
    if (at < 0) return;
    const prog = unquote(c.words[at]).replace(/[\\/]+$/, '');
    const progBase = baseOf(prog).toLowerCase();
    const { args: rest, from } = redirects(c.words.slice(at + 1));
    const runner = SCRIPT_RUNNER.test(progBase);

    // 1. A Final Factory player, or an FFU client (`ffu`, `ffu.exe`, `ffu-client`, `ffu-w9761-main.exe`, ...).
    if (PLAYER_BINARY.test(prog) || isFfuClientBinary(prog)) client(prog, own);
    // 2. `cargo bench` or `cargo run -p ffu-client` / `--bin ffu`
    else if (progBase === 'cargo' || progBase === 'cargo.exe') {
      const sub = rest.find((x) => !x.startsWith('-') && !x.startsWith('+'))?.toLowerCase();
      if (sub === 'bench') {
        out.loadOrUncapped ??= 'a `cargo bench` benchmark run';
      } else if (sub === 'run' || sub === 'r') {
        const isClient = rest.some((x, k) => {
          const prev = k > 0 ? rest[k - 1] : '';
          return ((prev === '-p' || prev === '--package' || prev === '--bin') && /^ffu(?:-client)?$/i.test(x)) || /^(?:-p|--package|--bin)=ffu(?:-client)?$/i.test(x);
        });
        if (isClient) {
          out.gpuLaunch ??= 'an FFU client launch (`cargo run` ffu-client)';
          if (!isHeld(own)) out.loose = true;
          if (isLoad(own)) out.loadOrUncapped ??= 'an uncapped/frame-rate FFU client run (`cargo run` ffu-client)';
        }
      }
    }
    // 3. A program the scan cannot name (`& $found --vsync off`), or a renamed one, given flags only the FFU client has.
    else if (!runner && !SCRIPT_EXT.test(prog) && (prog.startsWith('$') || /\.exe$/i.test(prog) || (/[\\/]/.test(prog) && !/^\/(?:usr|bin)\//.test(prog))) && !PS_OPERATOR.test(rest[0] ?? '') && CLIENT_ONLY_MARKER.test(own)) client(prog, own);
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
    const inCmd = o.cmd || /^cmd(?:\.exe)?$/.test(launcher);
    if (inCmd && /\s/.test(prog)) inline([prog, ...rest].join(' '), c.vars, true);
    /** Code that is a file's text (`eval "$(cat x)"`), or what a pipe or `<` brings. */
    const fileText = (code: string, vars = c.vars) => {
      const texts = FILE_TEXT.test(code) ? filesIn(code.split(/[\s"'`,;()=[\]{}<>]+/), c) : [];
      for (const t of texts) scanCode(t, c, out, {}, vars);
    };
    const stdin = () => {
      const texts = from.length ? filesIn(from, c) : c.piped ? [printed(i - 1)] : [];
      for (const t of texts) if (t !== undefined) scanCode(t, c, out, { args: rest.filter((w) => !w.startsWith('-')) });
    };
    if (/^(?:iex|invoke-expression|eval)$/.test(progBase)) {
      const code = rest.join(' ');
      inline(code);
      fileText(code);
      if (!rest.length) stdin();
      return;
    }
    if (/\[scriptblock\]::Create\(/i.test(seg)) fileText(own.includes('Create') ? fill(seg, c.vars, o.env) : seg);
    const pwsh = PWSH_RUNNER.test(progBase);
    const code = CODE_RUNNER.test(progBase);
    if (runner) {
      const flag = pwsh ? /^-(?:c|co\w*|e|ec|en\w*)$/i : code ? /^(?:-[cep]|--eval)$/ : /^-[a-z]*c$/;
      const codeAt = rest.findIndex((w) => flag.test(w));
      const fileAt = rest.findIndex((w) => !w.startsWith('-') && SCRIPT_EXT.test(w));
      if (codeAt >= 0 && (fileAt < 0 || codeAt < fileAt)) {
        const next = rest[codeAt + 1] ?? '';
        const all = rest.slice(codeAt + 1).join(' ');
        if (code) {
          const exe = CODE_START.test(next) ? clientExeIn(next) : undefined;
          if (exe) client(exe, flat(next), CODE_VALUE_MARKER.test(next));
        } else if (pwsh && next === '-') stdin();
        else if (pwsh && /^-e/i.test(rest[codeAt])) inline(Buffer.from(next, 'base64').toString('utf16le'));
        else {
          // `bash -c '"$0" "$1"' a b`: the words after the code are its arguments.
          const vars = new Map(c.vars);
          if (!pwsh) rest.slice(codeAt + 2).forEach((w, k) => vars.set(String(k), w));
          inline(all, vars);
          fileText(all, vars);
        }
        return;
      }
      // Test runners read their files as tests, not as the command under judgement; `bash -n` only checks a script.
      if (rest.includes('--test')) return;
      if (!pwsh && !code && /^-[a-z]*n[a-z]*$/.test(rest[0] ?? '')) return;
    }

    // 8. Invoked scripts (`bash legs1.sh`, `sh leg.sh ... ffu-w9761-main.exe`, `./run.sh`, `python run.py`, `& $script -Exe $exe`)
    let script: string | undefined;
    let scriptArgs = rest;
    if (runner) {
      const valued = pwsh ? VALUE_OPTION.pwsh : code ? VALUE_OPTION.code : VALUE_OPTION.shell;
      let k = pwsh ? rest.findIndex((w) => /^-f(?:ile?)?$/i.test(w)) + 1 : 0;
      if (!k) while (k < rest.length && (/^[-+]/.test(rest[k]) || valued.test(rest[k - 1] ?? '') || (code && rest[k] === 'run'))) k++;
      const reads = !pwsh && !code && rest.slice(0, k).some((w) => /^-[a-z]*s$/.test(w));
      script = reads ? undefined : rest[k];
      scriptArgs = rest.slice(k + 1);
      if (script === undefined && !code) stdin();
      if (script?.startsWith('<(')) {
        fileText(rest.join(' '));
        return;
      }
    } else if (SCRIPT_EXT.test(prog) || ((/[\\/]/.test(prog) || (inCmd && !READERS.test(progBase) && findScript(prog, c.dirs, o))) && !/\.exe$/i.test(prog) && !/^(?:\/usr)?\/s?bin\//.test(prog) && !isFfuClientBinary(prog) && !PLAYER_BINARY.test(prog))) script = prog;

    // A command inside a command: `flock l bash go.sh`, `xargs ./go.sh`, `find -exec`, cmd's `for ... do` and `if exist`.
    const runs = WRAPPERS.test(progBase) || (o.cmd === true && launcher === 'if');
    if ((script || !READERS.test(progBase)) && progBase !== 'cargo' && !isFfuClientBinary(prog)) {
      const into = script ? scriptArgs : rest;
      const start = /^(?:for|find)(?:\.exe)?$/.test(progBase) ? into.findIndex((w) => /^(?:do|-exec|-execdir|-ok)$/i.test(w)) + 1 : 0;
      const said = c.piped && /^(?:xargs|parallel)$/.test(progBase) ? (printed(i - 1) ?? '').split(/\s+/, 50).filter(Boolean) : [];
      const words = [...into.slice(start), ...said];
      const inner = start || (progBase !== 'for' && progBase !== 'find') ? words.findIndex((w, k) => {
        const base = baseOf(w).toLowerCase();
        if (/^cmd(?:\.exe)?$/.test(base) || (SCRIPT_RUNNER.test(base) && !/^(?:source|\.)$/.test(base))) return true;
        if ((runs || start > 0) && (SCRIPT_EXT.test(w) || /^\.?\.?[\\/].*[\\/]?[\w-]+$/.test(w) && findScript(w, c.dirs, o)?.text.startsWith('#!'))) return true;
        return isClientExePath(w) && (runs || start > 0 || CLIENT_ARGS.test(words.slice(k).join(' '))) && !script;
      }) : -1;
      if (inner >= 0) judge({ ...c, words: words.slice(inner), seg: words.slice(inner).join(' ') }, i);
    }
    if (!script) return;

    const exeArg = scriptArgs.find((w) => isGameOrFfuExeArg(w));
    const exeBase = exeArg && baseOf(exeArg);
    if (exeArg) out.gpuLaunch ??= `a script launching \`${exeBase}\``;
    if (BENCH_SCRIPTS.test(script)) {
      out.loadOrUncapped ??= `a benchmark harness (\`${path.basename(script)}\`)`;
      return;
    }
    const dirs = [...c.dirs, ...everywhere, ...(o.file ? [path.dirname(o.file)] : [])];
    // A loop's variable holds each of its scripts.
    const hits = [script, ...(/\s/.test(script) ? script.split(/\s+/).filter((w) => SCRIPT_EXT.test(w)) : [])].flatMap((name) => findScript(name, dirs, o) ?? []);
    const base = baseOf(script);
    const exeRun = () => {
      if (exeArg && isLoad(own)) out.loadOrUncapped ??= `a script running uncapped/timing \`${exeBase}\``;
    };
    if (!hits.length) {
      exeRun();
      // It cannot be read: what it is given says whether it runs a client. Refusing every such script would stop ordinary work.
      if ((exeArg && isClientExePath(exeArg)) || (runner && CLIENT_ARGS.test(own))) {
        out.gpuLaunch ??= `a script given a client's flags (\`${base}\`)`;
        if (!isHeld(own)) {
          out.loose = true;
          out.loadOrUncapped ??= `a client run by a script the guard cannot read (\`${base}\`)`;
        }
      }
      return;
    }
    for (const hit of hits) {
      // The same script with other arguments, or edited since, is another run.
      const key = `${hit.file.replace(/\\/g, '/').toLowerCase()} ${hit.text.length} ${scriptArgs.join(' ')}`;
      if (visited.has(key) || visited.size > 200) continue;
      visited.add(key);
      const child: Found = {};
      scanCode(hit.text, c, child, { file: hit.file, args: scriptArgs, cmd: /\.(?:cmd|bat)$/i.test(hit.file) });
      const via = ` (via ${baseOf(hit.file)})`;
      if (child.loose) out.loose = true;
      if (child.gpuLaunch) {
        out.gpuLaunch ??= child.gpuLaunch + via;
        // A script whose every client is held to a rate answers here only for the environment it is given.
        if (child.loose ? uncapped : envMarked) out.loadOrUncapped ??= `an uncapped/timing run${via}`;
      } else exeRun();
      if (child.loadOrUncapped) out.loadOrUncapped ??= child.loadOrUncapped + via;
      // Given a client and holding an uncapped flag of its own: it runs one, however it builds the command.
      else if (exeArg && isClientExePath(exeArg) && (!child.gpuLaunch || child.loose)) {
        const texts = CODE_EXT.test(hit.file) ? [hit.text] : hit.text.replace(/\\\r?\n/g, ' ').split('\n');
        if (texts.some((t) => CLIENT_ONLY_MARKER.test(withoutHeld(flat(t)).replace(/\$\w*/g, ''))) || CODE_VALUE_MARKER.test(hit.text)) out.loadOrUncapped ??= `an uncapped/frame-rate run of \`${exeBase}\`${via}`;
      }
    }
  };

  commands.forEach((c, i) => {
    if (!c.seg) return;
    judge(c, i);
    keepMade(c, i);
  });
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

const MAX_SCRIPT_BYTES = 1_000_000;
/** The most one check does: it runs before every shell command. What lies past it counts as a script that cannot be read. */
const MAX_COMMANDS = 20_000;
const MAX_LOOKUPS = 1_500;

/** Detect game/FFU GPU launches and uncapped/load/bench runs in a shell command and its invoked scripts. */
export function detectWorkload(
  cmd: string,
  o: { platform?: NodeJS.Platform; cwd?: string; env?: Record<string, string | undefined>; readFile?: (p: string) => string | undefined } = {},
): DetectedWorkload {
  const platform = o.platform ?? process.platform;
  const readFile =
    o.readFile ??
    ((p: string) => {
      try {
        // A client is hundreds of megabytes and a script is not.
        const stat = fs.statSync(p);
        return stat.isFile() && stat.size <= MAX_SCRIPT_BYTES ? fs.readFileSync(p, 'utf8') : undefined;
      } catch {
        return undefined;
      }
    });
  const seen = new Map<string, string | undefined>();
  const readOnce = (p: string) => {
    if (!seen.has(p)) {
      if (seen.size >= MAX_LOOKUPS) return undefined;
      seen.set(p, readFile(p));
    }
    return seen.get(p);
  };
  const out: Found = {};
  const env = Object.fromEntries(Object.entries(o.env ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const written = new Map<string, string>();
  // cygpath's `-m` is no commit message, whose text is taken out.
  const said = cmd.replace(/\b(cygpath|wslpath)((?:\s+-\w+)*?)\s+-m\b/g, '$1$2 -w');
  scanText(takeStoredText(said, written), { platform, dirs: o.cwd ? [o.cwd] : [], env, readFile: readOnce, written, budget: { commands: MAX_COMMANDS } }, 0, new Set(), out, new Map());
  delete out.loose;
  return out;
}

const SCALE_GUIDANCE =
  'Measure on a permitted computer instead (call mcp__machine__timed_place or hand back to your orchestrator to move the run) and scale the numbers for this machine, labeling scaled numbers as estimates.';

const HELD_GUIDANCE =
  'A run that is not a measurement is allowed when it is held to a rate: `--vsync off --frame-cap 60` (the cap does nothing without `--vsync off`), written out where the client is started. To film, connect to a server: `--connect <addr> --clip out.mp4 --seconds <n>` paces itself.';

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
    /** Whose paths the command uses; this computer's unless a test says otherwise. */
    platform?: NodeJS.Platform;
  },
): string | undefined {
  const bars = o.workBars?.();
  const refusal = o.benchRefusal?.();
  if (!bars?.noGpuWork && !bars?.noLoadTests && !refusal) return undefined;

  const workload = detectWorkload(cmd, { cwd: o.cwd, env: o.env, readFile: o.readFile, platform: o.platform });
  if (!workload.gpuLaunch && !workload.loadOrUncapped) return undefined;

  if (bars?.noGpuWork && workload.gpuLaunch) {
    return `Refused (w9771): this machine has noGpuWork ON (${bars.noGpuWork}). ${workload.gpuLaunch[0].toUpperCase()}${workload.gpuLaunch.slice(1)} cannot run here, even when the brief names this machine. ${SCALE_GUIDANCE}`;
  }
  if (bars?.noLoadTests && workload.loadOrUncapped) {
    return `Refused (w9771): this machine has noLoadTests ON (${bars.noLoadTests}). ${workload.loadOrUncapped[0].toUpperCase()}${workload.loadOrUncapped.slice(1)} cannot run here, even when the brief names this machine. ${SCALE_GUIDANCE} ${HELD_GUIDANCE}`;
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
