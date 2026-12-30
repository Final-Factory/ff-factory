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
 * and any shell/Python/PowerShell scripts it invokes (up to MAX_DEPTH deep):
 *   1. `noGpuWork` ON: refuses game players (`finalfactory`, `player_slots.py launch`), FFU clients (`ffu`, `ffu.exe`,
 *      renamed `ffu-*.exe`, `cargo run -p ffu-client` / `--bin ffu`), and screen captures (`ffmpeg` screen grab).
 *   2. `noLoadTests` ON: refuses uncapped/frame-rate/timing game or FFU runs, `cargo bench`, load/stress/soak runs, and
 *      bench harnesses (`world_bench.sh`, `p4.sh time`).
 *   3. Refused exclusive bench lock (without a currently held exclusive ticket): refuses game/FFU/uncapped/load runs so a
 *      worker cannot strip `bench_queue.py` and run unticketed after a refusal.
 *   4. `noPlayers` hold (w11617): refuses every game player and FFU client that `noGpuWork` refuses, and nothing else: the
 *      Unity editor (its project folder may be called FinalFactory), screen captures and headless FFU go on.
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
 *   - `--vsync off --frame-cap <n>` with n up to 60 is held to that rate, and a `--clip` of a server or of a local game
 *     sleeps to each frame's time, so neither is a load test. A cap without `--vsync off` holds nothing: the client paces
 *     only with it off. `--world` and `--frames` never pace. A cap in a variable counts only when every value the script
 *     can give it is a cap.
 *   - One check does a bounded amount of work (MAX_COMMANDS, MAX_LOOKUPS), and a command past the bound is refused.
 *
 * w11757 (2026-12-28): m3 refused `<shims>/ff-leftovers list`: the scan follows the shim into machine/leftovers.ts and took a
 * player's path in a comment for a launch. Comments in Python and Node code are no longer read, and `ffu-slot` by its path or
 * as `ffu-slot.cmd` is no client. What `ff-leftovers launch` and `unity-slot run --` start is judged as a command of its own. server/w11757WorkerCommands.test.ts judges the real shims and the programs they start.
 *
 * Normal CPU builds and unit tests (`cargo build`, `cargo test`, `ffu-slot`, `git`, `grep`) pass unaffected.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BenchRefusalMark } from '../machine/benchLock.ts';
import type { ShellBars } from '../shared/workSettings.ts';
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
  // The name ffu-slot gives its time limit's shell (machine/ffuSlots.ts armRunWatchdog, w11757).
  'ffu-slot-watchdog',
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
  // On Windows a tool is started through its .cmd (`ffu-slot.cmd`, w11757); what that script runs is read as any script's.
  const stem = base.replace(/\.(?:exe|cmd)$/i, '').toLowerCase().replace(/^(ffu_\w+)-[0-9a-f]{16}$/, (_, crate: string) => crate.replace(/_/g, '-'));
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
/** The client's benchmark: it draws that many frames as fast as it can. Read on a launch's own words only. */
const FRAMES_MARKER = /--frames(?:=|\s+)(?:\d|\$)/i;
/** The highest rate a run may be held to and still be no load test. */
const HELD_FPS = 60;

/** Whether a launch, flattened, is held to HELD_FPS: by the client's cap, or as a connected clip, which paces itself. */
function isHeld(own: string): boolean {
  const upTo = (flag: string) => [...own.matchAll(new RegExp(`--${flag}(?:=|\\s+)(\\S+)`, 'gi'))].map((m) => /^\d+(?:\.\d+)?$/.test(m[1]) && Number(m[1]) > 0 && Number(m[1]) <= HELD_FPS);
  // The --world window reads no cap, and --frames is the client's own benchmark.
  if (/--world\b/.test(own) || FRAMES_MARKER.test(own)) return false;
  // A server's clip and one of a local game are drawn by the same loop, which sleeps to each frame's time.
  if (/--clip\b/.test(own)) return /--(?:connect|gateway|new-game|continue)\b/.test(own) && upTo('fps').every(Boolean);
  const caps = upTo('frame-cap');
  return caps.length > 0 && caps.every(Boolean) && /--vsync(?:=|\s+)off\b/i.test(own);
}
/** Frame timing set in the environment, which reaches a launch from any command before it. */
const ENV_MARKER = /\bFFU_FRAME_TRACE\b|\bFFU_VSYNC\s*=\s*0\b|\bFFU_PRESENT_MODE\s*=\s*immediate\b/i;
const withoutHeld = (own: string) => (isHeld(own) ? own.replace(HELD_MARKER, ' ') : own);

/**
 * Whether the cap a launch is read with is the one it always runs with. The scan reads a text once, from top to bottom:
 * `CAP=60; if fast; then CAP=off; fi`, `--cap) CAP="$2"` and a function called again with `off` all leave 60 or a guess
 * in the variable. So every value a text gives a variable the launch uses must itself be a cap, and one the scan cannot
 * read is accepted only as the variable's one value. `raw` is the launch as written, `texts` its script and its callers.
 */
function capIsSteady(raw: string, texts: readonly string[]): boolean {
  const said = texts.join('\n');
  const code = texts[0] ?? '';
  const functions = /\bfunction\s+[\w-]+|\b[\w-]+\s*\(\)\s*\{/.test(code);
  const shifts = code.search(/\bshift\b|\bset\s+--/);
  const seen = new Set<string>();
  type Use = 'cap' | 'vsync' | 'words';
  const good: Record<Use, (v: string) => boolean> = {
    cap: (v) => /^\d+(?:\.\d+)?$/.test(v) && Number(v) > 0 && Number(v) <= HELD_FPS,
    vsync: (v) => /^off$/i.test(v),
    words: (v) => {
      const own = flat(v);
      const caps = [...own.matchAll(/--frame-cap(?:=|\s+)([^\s$]\S*)/gi)];
      const syncs = [...own.matchAll(/--vsync(?:=|\s+)([^\s$]\S*)/gi)];
      return caps.every((m) => good.cap(m[1])) && syncs.every((m) => good.vsync(m[1])) && !UNCAPPED_OR_TIMING_MARKER.test(own.replace(HELD_MARKER, ' ').replace(/\$/g, '?')) && !FRAMES_MARKER.test(own);
    },
  };
  const steady = (text: string, use: Use | undefined): boolean => {
    for (const m of text.matchAll(VAR_REF)) {
      const before = flat(text.slice(0, m.index)).split(' ').at(-1) ?? '';
      const as: Use = use && use !== 'words' ? use : /^--(?:frame-cap|fps)=?$/i.test(before) ? 'cap' : /^--vsync=?$/i.test(before) ? 'vsync' : 'words';
      const name = String(m[1] ?? m[3] ?? m[4] ?? m[5] ?? m[6] ?? '@');
      if (/^(?:@|args|\d+)$/i.test(name)) {
        // A function's own arguments are not the script's, which are what the scan fills in.
        const at = shifts >= 0 && shifts < code.indexOf(m[0]);
        if (as !== 'words' ? functions || at : functions && !texts[0].split('\n').every((line) => !/--frame-cap(?:=|\s+)["']?off|--uncapped|--no-vsync/i.test(line))) return false;
        continue;
      }
      if (seen.has(`${name} ${as}`)) continue;
      seen.add(`${name} ${as}`);
      if (as !== 'words' && new RegExp(`\\bread\\s[^\\n;|&]*\\b${name}\\b`, 'i').test(said)) return false;
      const values = [...valuesOf(name, said)];
      const literal = (v: string) => !/[$%`]/.test(v);
      if (values.some((v) => literal(v) && !good[as](v))) return false;
      if (values.some((v) => !literal(v) && ((as !== 'words' && values.length > 1) || (as === 'words' && !good.words(v)) || !steady(v, as)))) return false;
    }
    return true;
  };
  return steady(raw, undefined);
}

/** Every value a text gives a variable: `CAP=60`, `$cap = "60"`, `set CAP=60`, `A+=(...)` and `for cap in 30 60`. */
function* valuesOf(name: string, text: string): Generator<string> {
  const value = `("(?:\\\\.|[^"\\\\])*"|'[^']*'|[@]?\\([^()]*\\)|@\\{[^{}]*\\}|\\$\\([^()]*\\)|\\$\\{[^{}]*\\}|[^\\s;&|)}"']+(?:\\s*,\\s*[^\\s;&|)}]+)*)`;
  const shell = new RegExp(`(?<![\\w$-])"?${name}\\+?=(?!=)${value}`, 'gi');
  const pwsh = new RegExp(`(?<!\\[\\s*|\\btest\\s+)\\$(?:\\w+:)?${name}\\s*\\+?=(?!=)\\s*${value}(?:\\s*,\\s*${value})*`, 'gi');
  for (const m of text.matchAll(shell)) yield unquote(m[1]);
  for (const m of text.matchAll(pwsh)) yield unquote(m[0].slice(m[0].indexOf('=') + 1).trim());
  for (const m of text.matchAll(new RegExp(`\\bfor(?:each)?\\s*\\(?\\s*[$%]*${name}\\s+in\\s+([^;\\n]*)`, 'gi'))) yield* flat(m[1]).split(' ').filter((w) => w && w !== 'do');
}

/** Flags only the FFU client has: they name a client launch whose program word cannot be read. */
const CLIENT_ONLY_MARKER = /--(?:vsync|frame-cap)(?:=|\s+)(?:off\b|\$)/i;
/** What only a client launch is given: with it, a script that cannot be read is taken for one. */
const CLIENT_ARGS = /--(?:headless-window|ui-script|frame-cap|vsync|uncapped)\b|\.ffs\b/i;
/** The same with a value Python or Node code computes: `"--vsync", vsync`. */
const CODE_VALUE_MARKER = /["'`]--(?:vsync|frame-cap)["'`]\s*,\s*[a-z_]/i;

const STRESS_BINARIES = new Set(['stress', 'stress-ng', 'sysbench', 'prime95', 'furmark']);
const BENCH_SCRIPTS = /(?:^|[\\/])(?:world_bench\.sh|p4\.sh)$/i;
const HEADLESS_LOAD_WORDS = /\b(?:bench|--bench|stress|soak|load-test|saturation)\b/i;

/** macOS `open`'s options that take a value: `-a`, `-b`, `-u` and `-s`, with letters before them in one word (`-na`), and the long ones. */
const OPEN_VALUE = /^-([A-Za-z]*?)([abus])(.*)$/;
const OPEN_LONG_VALUE = /^(?:-[io]|--(?:stdin|stdout|stderr|env|arch))$/;
/** The game's bundle id (its ProjectSettings' applicationIdentifier). */
const PLAYER_BUNDLE = /^com\.never-games\.finalfactory$/i;
const STEAM_RUN = /^steam:\/\/(?:run|rungameid|launch)\//i;

/**
 * w11617: the game player or FFU client macOS `open` starts, given the words after it: by path, by app name (`-a`), by bundle id
 * (`-b`) or through Steam. A checkout folder called FinalFactory opens in Finder, `-R` shows a file there, and what follows
 * `--args` belongs to the app.
 */
function openedClient(words: string[], copied: (base: string) => boolean): string | undefined {
  const isApp = (w: string) => isGameOrFfuExeArg(w) || isFfuClientBinary(w) || copied(baseOf(w).toLowerCase());
  const files: string[] = [];
  let hit: string | undefined;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '--args') break;
    if (OPEN_LONG_VALUE.test(w)) {
      i++;
      continue;
    }
    const m = OPEN_VALUE.exec(w);
    if (m) {
      const value = m[3] || (words[++i] ?? '');
      if (m[2] === 'a' && isApp(value)) hit ??= value;
      if (m[2] === 'b' && PLAYER_BUNDLE.test(value)) hit ??= value;
      if (m[2] === 'u') files.push(value);
    } else if (/^-[A-Za-z]*R/.test(w) || w === '--reveal') return undefined;
    else if (!w.startsWith('-')) files.push(w);
  }
  return hit ?? files.find((f) => STEAM_RUN.test(f) || (isApp(f) && (/\.app[\\/]*$/i.test(f) || isClientExePath(f) || copied(baseOf(f).toLowerCase()))));
}

/** A Unity editor: the folders and build targets it is given are not programs it starts. */
const UNITY_EDITOR = /^unity(?:\.exe)?$/i;
/** `player_slots.py`'s commands that start no player: they list, end or clean up. */
const SLOT_UPKEEP = /^(?:release|status|prune|root|fixed-root|paths|mine|guard|firewall)$/;
/** The game repo's scripts that name the player's file and start none: a build in the Unity editor, a release's status, slot upkeep. */
const startsNoPlayer = (base: string, args: string[]) => /^(?:build_player\.sh|release-status\.py)$/.test(base) || (base === 'player_slots.py' && SLOT_UPKEEP.test(args.find((w) => !w.startsWith('-')) ?? ''));
/** The command FF Factory's own launchers start (w11757): `ff-leftovers launch <cmd>` and `unity-slot run ... -- <cmd>`, or the program behind each. */
const UNITY_SLOT_TOOL = /^(?:unity-slot(?:\.cmd)?|unityslots\.ts)$/;
function commandGivenTo(tool: string, args: string[]): string[] {
  if (/^(?:ff-leftovers(?:\.cmd)?|leftovers\.ts)$/.test(tool)) return args[0] === 'launch' ? args.slice(1) : [];
  if (UNITY_SLOT_TOOL.test(tool)) return args[0] === 'run' && args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
  return [];
}
/**
 * w11866: whether `tool` + `args` is a sanctioned exclusive bench-ticketed `unity-slot run ... -- <cmd>` invocation
 * (machine/unitySlots.ts: `--bench exclusive`, or `FF_UNITY_SLOT_BENCH=exclusive` without `--bench shared`, and without
 * `FF_BENCH_TICKETS=off` / `FF_BENCH_TICKET` / `FF_UNITY_SLOT_HELD` bypassing the ticket).
 */
function isExclusiveUnitySlotRun(tool: string, args: string[], prefix: string[], vars: Vars, env: Env): boolean {
  if (!UNITY_SLOT_TOOL.test(tool) || args[0] !== 'run') return false;
  const sep = args.indexOf('--');
  if (sep < 0) return false;
  const inline = new Map<string, string>();
  for (const w of prefix) {
    const eq = w.indexOf('=');
    if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w.slice(0, eq))) inline.set(w.slice(0, eq).toLowerCase(), unquote(w.slice(eq + 1)));
  }
  const envVal = (name: string) => inline.get(name) ?? vars.get(name) ?? env?.[name];
  if (envVal('ff_bench_tickets') === 'off' || envVal('ff_bench_ticket') || Number(envVal('ff_unity_slot_held'))) return false;
  let bench: string | undefined;
  for (let i = 1; i < sep; i++) {
    const a = args[i];
    if (a === '--bench') bench = args[++i];
    else if (a.startsWith('--bench=')) bench = a.slice('--bench='.length);
  }
  if (bench !== undefined) return bench === 'exclusive';
  return envVal('ff_unity_slot_bench') === 'exclusive';
}
/** A path that ends in a folder named like the game (`~/FinalFactory`): a checkout, not a player. */
const isCheckoutPath = (w: string) => /[\\/]finalfactory[\\/]*$/i.test(w) && !isClientExePath(w);

export interface DetectedWorkload {
  /** Present when the command/script launches a game player, FFU client, or screen capture. */
  gpuLaunch?: string;
  /** The game player or FFU client among them (w11617): `gpuLaunch` may name a screen capture, or an editor's project folder. */
  playerLaunch?: string;
  /** Present when the command/script runs an uncapped/frame-rate/timing/load/benchmark workload. */
  loadOrUncapped?: string;
  /** w11866: present when a gpuLaunch or loadOrUncapped workload is NOT wrapped in a sanctioned exclusive bench-ticket launcher. */
  unticketed?: string;
  /** Present when the scan reached its bound: what lies past it was not read. */
  tooLong?: boolean;
}
/** What one text was found to run, and whether a client it starts is not held to a rate (isHeld). */
interface Found extends DetectedWorkload {
  loose?: boolean;
  unticketedGpu?: string;
  unticketedLoad?: string;
}

function unquote(w: string): string {
  return w.replace(/^["']|["']$/g, '');
}

function tokenize(seg: string): string[] {
  // A quoted part may stand inside a word: `RUN="ffu --vsync off"`, `"$T"/go.sh`.
  return (seg.trim().match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|\\["']|[^\s"'])+|\S+/g) ?? []).map((w) => w.replace(/\\["']|"((?:\\.|[^"\\])*)"|'([^']*)'/g, (m, a, b) => a ?? b ?? m));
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
const READERS = /^(?:echo|printf|cat|grep|egrep|rg|sed|awk|head|tail|less|wc|ls|dir|cp|mv|rm|ln|touch|mkdir|chmod|chown|stat|file|diff|cmp|sort|uniq|cut|tr|tee|test|\[+|which|where|type|command|man|git|gh|ff-pr|kill|pkill|pgrep|killall|taskkill|tasklist|ps|wait|trap|export|set|unset|alias|shellcheck|shfmt|write-\w+|get-\w+|select-\w+|test-\w+|remove-\w+|copy-\w+|copy|xcopy|robocopy|move|del|erase|ren|rename|md|rd|rmdir|move-\w+|set-\w+|add-\w+|out-\w+|stop-\w+|gc|gci|ssh|scp|rsync|curl|docker)(?:\.exe)?$/;
/** Programs that run the command given after their own options. */
const WRAPPERS = /^(?:xargs|parallel|flock|find|strace|ltrace|gdb|lldb|watch|script|unbuffer|taskset|chrt|uv|poetry|busybox|wsl|doas|systemd-run|numactl|prlimit|arch|forfiles|start-job|start-threadjob|conhost|mintty|runas|renderdoccmd)(?:\.exe)?$/;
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
    .replace(/(?<!\\)`((?:bash|sh|zsh|source|cat|cygpath|pwd|dirname|realpath|readlink|"?\$\{?\w+\}?"?[\s/]|"?(?:[A-Za-z]:)?\.{0,2}\/)[^`\n]*)(?<!\\)`/g, (_m, code) => `$(${code})`)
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

/**
 * w11757: Python or Node code without the comments that fill whole lines: machine/leftovers.ts, which `ff-leftovers` runs, tells
 * in one of a player at `V:/ffw/players/slot1-1/player/finalfactory.exe`, and m3 refused `ff-leftovers list` for it. Only what
 * cannot be code goes, since a line taken out wrongly would hide a launch: `//` and `#` before a word stay (`//host/share/ffu.exe`
 * in a script's text, `#exe = ...` in a class), and a block ends at the first line that does not start with `*`.
 */
function withoutCodeComments(code: string): string {
  let block = false;
  return code
    .split('\n')
    .map((line) => {
      block = block ? /^\s*(?:\*|$)/.test(line) : /^\s*\/\*(?:[\s*!]|$)/.test(line);
      if (!block) return /^\s*(?:\/\/|#)(?![\w$.])/.test(line) ? '' : line;
      const end = line.indexOf('*/');
      if (end < 0) return '';
      block = false;
      return line.slice(end + 2);
    })
    .join('\n');
}

/** The simple commands of a text, the ones inside `{ }`, `( )` and `$( )` included. */
function commandsOf(text: string, budget: Budget, nested = true): string[] {
  const joined = text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+`\n[ \t]*/g, ' ')
    .replace(/[@=]\([^()]*\)/g, oneLine)
    .replace(/@\{[^{}]*\}/g, (m) => oneLine(m).replace(/;/g, ','));
  const out: string[] = [];
  let copied = 0;
  for (const seg of splitCommands(joined, PIPED)) {
    out.push(seg);
    // Python's brackets are calls and tuples, not commands; a comment's are prose.
    if (!nested || seg.trimStart().startsWith('#')) continue;
    let quote = '';
    for (let i = 0; i < seg.length; i++) {
      const c = seg[i];
      const before = seg[i - 1] ?? '';
      // An escaped quote inside a string (`"{\"a\": 1}"`), not the end of a Windows folder (`"F:\dir\" x`).
      if (c === '"' && quote === c && before === '\\' && /\S/.test(seg[i + 1] ?? '')) continue;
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
      // A quoted word alone in brackets is a value (`Get-Item ("ffu.exe")`) and one before a colon is JSON; `$("$X" a)` runs.
      if (inner && !/^(?:\\["']|(?:"[^"]*"|'[^']*')\s*(?:[)},:]|$))/.test(inner)) {
        copied += inner.length;
        if (copied > MAX_NESTED) {
          budget.over = true;
          return out;
        }
        out.push(inner.replace(/[)}\s]+$/, ''));
      }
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
const PS_CODE_START = /Diagnostics\.Process\]::Start|ProcessStartInfo|\.FileName\s*=|Win32_Process\b[\s\S]*\bCreate\b|\bprocess\s+call\s+create\b|^schtasks\b|^Register-ScheduledTask\b|New-ScheduledTaskAction\b/i;
/** Python or Node code that starts a process. */
const CODE_START = /\bsubprocess\b|\bPopen\b|\bos\.(?:system|startfile|exec\w*|spawn\w*)|\bchild_process\b|\bspawn(?:Sync)?\(|\bexec(?:File)?(?:Sync)?\(|\bBun\.spawn/;
/** The value Python or Node code gives a name, when it gives it one literal and no other. */
function onlyValueIn(code: string, name: string): string | undefined {
  const all = [...code.matchAll(new RegExp(`(?<![\\w.])${name}\\s*(?::\\s*\\w+\\s*)?[+-]?=(?!=)\\s*([^\\n;]*)`, 'g'))].map((m) => /^(?:"([^"\n]*)"|'([^'\n]*)'|(\d+(?:\.\d+)?))\s*(?:#.*|\/\/.*)?$/.exec(m[1].trim()));
  return all.length === 1 && all[0] ? (all[0][1] ?? all[0][2] ?? all[0][3]) : undefined;
}

/** The command lines Python or Node code hands to a process-starting call, as far as its strings say them. */
function shellIn(code: string): string[] {
  const lines: string[] = [];
  const calls = /\b(?:subprocess\.\w+|Popen|check_(?:call|output)|os\.(?:system|popen|startfile|exec\w*|spawn\w*)|(?:spawn|exec|execFile|fork)(?:Sync)?|Bun\.spawn(?:Sync)?)\s*\(/g;
  for (const m of code.matchAll(calls)) {
    if (lines.length >= 200) break;
    const words: string[] = [];
    let depth = 1;
    let i = m.index + m[0].length;
    for (const end = Math.min(code.length, i + 4_000); i < end && depth > 0; ) {
      const t = /^(?:[frbu]{0,2}("{3}|'{3})([\s\S]*?)\1|[frbu]{0,2}"((?:\\.|[^"\\\n])*)"|[frbu]{0,2}'((?:\\.|[^'\\\n])*)'|`((?:\\.|[^`\\])*)`|([A-Za-z_][\w.]*)(\s*=(?!=))?)/.exec(code.slice(i, end));
      if (!t) {
        if (/[([{]/.test(code[i])) depth++;
        else if (/[)\]}]/.test(code[i])) depth--;
        i++;
        continue;
      }
      i += t[0].length;
      if (t[7]) continue; // a keyword argument's name
      const word = t[6] ? onlyValueIn(code, t[6].replace(/\./g, '\\.')) : (t[2] ?? t[3] ?? t[4] ?? t[5] ?? '').replace(/\\(["'`\\])/g, '$1').replace(/\$?\{(\w+)\}/g, (all, name) => onlyValueIn(code, name) ?? all);
      if (word) words.push(word);
    }
    // One string is a command line; more are its words.
    if (words.length) lines.push(words[0].includes(' ') ? words[0] : words.map((w) => (/\s/.test(w) ? `'${w.replace(/'/g, '')}'` : w)).join(' '));
  }
  return lines;
}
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

interface Budget {
  commands: number;
  /** The scan stopped at a bound. */
  over?: boolean;
}
interface ScanOptions {
  platform: NodeJS.Platform;
  /** The folders a relative path is looked for in: where the shell stands first, then every other it has stood in. */
  dirs: readonly string[];
  env?: Env;
  readFile: (p: string) => string | undefined;
  /** What is left of the work one check may do, shared by every script it follows. */
  budget: Budget;
  /** Names the command gives a copy of a client (`cp ffu.exe base.exe`). */
  clients: Set<string>;
  /** The scripts being read into this one (`. env.sh`), so two that read each other end. */
  sourcing?: readonly string[];
  /** The texts that call this one, nearest first, cut to a bound. */
  callers?: readonly string[];
  /** Files the command itself makes (`cat > x <<EOF`, `cp`, `sed`, `echo >`), by base name: they are not on disk yet. */
  written: Map<string, string>;
  /** Whether the text is cmd's, which runs `go` as go.cmd. */
  cmd?: boolean;
  /** The script being read, and the arguments it was given. */
  file?: string;
  args?: string[];
  /** w11866: true while scanning the inner command of a sanctioned exclusive bench-ticketed launcher. */
  ticketed?: boolean;
}

interface ScannedCommand {
  seg: string;
  /** It reads the output of the command before it. */
  piped?: boolean;
  words: string[];
  /** The command as written, before its variables are filled in. */
  raw: string;
  /** The command flattened with its variables filled in: what the markers are read on. */
  own: string;
  dirs: readonly string[];
  vars: Vars;
}

const baseOf = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p;
const count = (text: string, chars: RegExp) => text.match(chars)?.length ?? 0;

/** Data in a command (`{"a": 1}`, a paragraph) is not looked up on disk. */
const canBeFile = (name: string) => name.length < 300 && !/["'{}<>|*?\n]/.test(name);

/** A script by the name a command gives it: one the command itself makes, else one on disk; in cmd and PowerShell `go` is go.cmd. */
function findScript(name: string, dirs: readonly string[], o: ScanOptions): { file: string; text: string } | undefined {
  if (!canBeFile(name)) return undefined;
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

/** The steps a pattern may take over a text before it is left out: JavaScript tries every split of a line between its `.*`. */
const MAX_SED_STEPS = 2e7;

/** `sed`'s substitutions applied to a text, line by line as sed does; its other commands leave it as it is. */
function sedText(words: string[], text: string): string {
  let steps = 0;
  const given = words.flatMap((w, i) => (/^(?:-e|--expression)$/.test(words[i - 1] ?? '') ? [w] : []));
  let out = text;
  for (const code of given.length ? given : words.filter((w) => !w.startsWith('-')).slice(0, 1)) {
    for (const m of code.matchAll(/(?:^|[;\s\d/$])s([/|#,@!~%])((?:\\.|(?!\1).)*)\1((?:\\.|(?!\1).)*)\1([gI\d]*)/g)) {
      const plain = words.some((w) => /^-[a-z]*[Er]/.test(w)) ? m[2] : m[2].replace(/\\?[+?(){}|]/g, (c) => (c.length > 1 ? c[1] : `\\${c}`));
      try {
        // A repeat of a repeat, or of alternatives, can take for ever on a line of 30 letters.
        if (/\([^()]*[+*|{][^()]*\)(?:[+*]|\{)/.test(plain)) continue;
        const re = new RegExp(plain, m[4].includes('g') ? 'g' : '');
        const repeats = count(plain, /[+*]|\{\d*,/g);
        out = out
          .split('\n')
          .map((line) => {
            const cost = line.length ** Math.max(repeats, 1);
            if (steps + cost > MAX_SED_STEPS) return line;
            steps += cost;
            return line.replace(re, () => m[3].replace(/\\(.)/g, '$1'));
          })
          .join('\n');
      } catch {
        // Not an expression JavaScript reads: the text stays.
      }
    }
  }
  return out;
}

/** Every command of a text, each with its variables as they stand there. */
function readCommands(source: string, o: ScanOptions, vars: Scope): ScannedCommand[] {
  const scriptDir = o.file ? path.dirname(o.file) : undefined;
  if (scriptDir) vars.set('psscriptroot', scriptDir);
  const own = o.file && CODE_EXT.test(o.file) ? source : takeCode(source, o.written);
  const text = foldPaths(o.args ? bindParams(own, o.args, vars) : own, scriptDir);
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
  for (const raw of commandsOf(o.cmd ? text : withoutComments(text), o.budget, !(o.file && CODE_EXT.test(o.file)))) {
    if (o.budget.commands-- <= 0) {
      o.budget.over = true;
      break;
    }
    const piped = raw.startsWith(PIPED);
    let seg = raw.replace(PIPED, '').trim().replace(/^[&@]\s*(?=["'$\w.])/, '');
    // The end of a group that opened in an earlier command: `(cd /tmp && bash go.sh)`.
    while (/[)}]$/.test(seg) && count(seg, /[)}]/g) > count(seg, /[({]/g)) seg = seg.slice(0, -1).trimEnd();
    if (!seg || seg.startsWith('#')) continue;
    const own = flat(fill(seg, vars, o.env));
    const asWritten = seg;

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
      commands.push({ seg: '', words: [], raw: asWritten, own, dirs, vars });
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
    // `$RUN --name a`, with the whole command line in RUN: the shell splits it into words.
    if (/^\$\{?\w+\}?$/.test(tokens[0] ?? '') && !/^["']/.test(seg) && /\s-/.test(words[0])) words.splice(0, 1, ...tokenize(words[0]));

    // `for s in a.sh b.sh`: the loop's variable is each of them in turn, kept as one list of words.
    if (/^for(?:each)?$/i.test(words[0] ?? '') && words[2] === 'in' && words.slice(3).some((w) => SCRIPT_EXT.test(w) || isClientExePath(w))) vars.set(words[1].toLowerCase(), words.slice(3).join(' '));
    // `for cap in 30 60`: the highest of them (capIsSteady checks that each is a cap).
    else if (/^for$/i.test(words[0] ?? '') && words[2] === 'in' && words.length > 3 && words.slice(3).every((w) => /^\d+$/.test(w))) vars.set(words[1].toLowerCase(), String(Math.max(...words.slice(3).map(Number))));

    if (/^(?:cd|pushd|set-location|push-location|sl|chdir)$/i.test(words[0] ?? '')) {
      const to = words.slice(1).find((w) => !w.startsWith('-') && !/^\/d$/i.test(w));
      if (dirs[0]) vars.set('oldpwd', dirs[0]);
      if (to) dirs = [...new Set([...resolvePaths(to, dirs.slice(0, 1), o.env, o.platform), ...dirs])].slice(0, MAX_DIRS);
      stand();
    }
    // `. env.sh` sets its variables and its folder here.
    if (/^(?:source|\.)$/.test(words[0] ?? '') && words[1]) {
      const hit = findScript(words[1], dirs, o);
      const reading = o.sourcing ?? [];
      const last = hit && !CODE_EXT.test(hit.file) && !reading.includes(hit.file) && reading.length < 20 ? readCommands(hit.text, { ...o, dirs, file: hit.file, args: undefined, sourcing: [...reading, hit.file] }, vars).pop() : undefined;
      if (last) dirs = last.dirs;
      if (scriptDir) vars.set('psscriptroot', scriptDir);
    }
    // The folder one command is given for itself: `env -C`, `Start-Process -WorkingDirectory`, `start /D`.
    const own1 = all.flatMap((w, i) => (w === '-C' || /^(?:--chdir|--directory|-wd|-wo\w*|\/D)$/i.test(w) ? [all[i + 1] ?? ''] : (/^--(?:chdir|directory)=(.+)$/.exec(w)?.slice(1) ?? [])));
    const at = own1.flatMap((w) => resolvePaths(w, dirs.slice(0, 1), o.env, o.platform));
    commands.push({ seg, piped, words, raw: asWritten, own, dirs: at.length ? [...at, ...dirs] : dirs, vars: varsNow() });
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
    // `command -v ffu` only asks where it is.
    if (lower === 'command' && /^-[vV]$/.test(words[i + 1] ?? '')) return { at: i, launcher };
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
  if (depth > MAX_DEPTH) return;
  const commands = readCommands(source, o, new Scope(parentVars));
  const everywhere = [...[...new Set(commands.flatMap((c) => c.dirs.slice(0, MAX_DIRS)))].slice(0, MAX_DIRS), ...resolvePaths('/tmp', [], o.env, 'win32')];
  // The markers are read on all commands together: a script may set FFU_VSYNC or build its argument list away from the launch.
  const texts = [withoutComments(source), ...(o.callers ?? [])];
  const steady = new Map<string, boolean>();
  /** Whether a command is a launch held to a rate, whichever way its script goes. */
  const heldBy = (c: ScannedCommand) => {
    if (!isHeld(c.own)) return false;
    if (!steady.has(c.raw)) steady.set(c.raw, !/[$%]/.test(c.raw) || capIsSteady(c.raw, texts));
    return steady.get(c.raw) === true;
  };
  const unheld = (c: ScannedCommand) => (heldBy(c) ? c.own.replace(HELD_MARKER, ' ') : c.own);
  const uncapped = UNCAPPED_OR_TIMING_MARKER.test(commands.map(unheld).join(' '));
  const envMarked = ENV_MARKER.test(commands.map((c) => c.own).join(' '));
  /** Whether a launch with these words is a load test: one held to a rate answers only for itself and the environment. */
  const isLoad = (c: ScannedCommand) => (heldBy(c) ? envMarked || UNCAPPED_OR_TIMING_MARKER.test(unheld(c)) : uncapped || FRAMES_MARKER.test(c.own));
  // `ffu-bots` and `ffu-gateway` draw nothing: their `--seconds "$S"` bound a server scenario, so only a marker written out counts, as before.
  const written = UNCAPPED_OR_TIMING_MARKER.test(source.replace(/\$/g, '?'));
  const markGpu = (what: string, ticketed: boolean) => {
    out.gpuLaunch ??= what;
    if (!ticketed) out.unticketedGpu ??= what;
  };
  const markLoad = (what: string, ticketed: boolean) => {
    out.loadOrUncapped ??= what;
    if (!ticketed) out.unticketedLoad ??= what;
  };
  const player = (what: string, ticketed = !!o.ticketed) => {
    markGpu(what, ticketed);
    out.playerLaunch ??= what;
  };
  const client = (exe: string, held: boolean, load: boolean, ticketed = !!o.ticketed) => {
    const bare = exe.replace(/[\\/]+$/, '');
    const base = baseOf(bare).toLowerCase();
    const game = PLAYER_BINARY.test(bare);
    const drawless = /^ffu-(?:bots|gateway)(?:\.exe)?$/.test(base);
    if (!drawless) {
      player(game ? `a game player launch (\`${base}\`)` : `an FFU client launch (\`${base}\`)`, ticketed);
      if (!held) out.loose = true;
    }
    if (drawless ? written : load) markLoad(game ? `an uncapped/timing game player run (\`${base}\`)` : `an uncapped/frame-rate FFU client run (\`${base}\`)`, ticketed);
  };

  // Python and Node code names the program in a list or a string, not as a command.
  if (o.file && CODE_EXT.test(o.file)) {
    judgeCode(source, { ...commands[0], dirs: o.dirs, vars: parentVars, own: '', raw: '', seg: '', words: [] }, [path.dirname(o.file)], !!o.ticketed);
    return;
  }

  /** Scan another text as part of this one: code in a command, or a script's. */
  function scanCode(code: string, c: ScannedCommand, into: Found, extra: Partial<ScanOptions> = {}, vars = c.vars): void {
    scanText(code, { ...o, callers: texts.filter((t) => t.length < 100_000).slice(0, 6), dirs: [...new Set([...c.dirs, ...everywhere])], file: undefined, args: undefined, ...extra }, depth + 1, visited, into, vars);
  }

  /** Python or Node code: the client it names, and what it hands to a shell. */
  function judgeCode(text: string, c: ScannedCommand, dirs: string[] = [], ticketed = !!o.ticketed): void {
    const code = withoutCodeComments(text);
    if (!CODE_START.test(code)) return;
    const exe = clientExeIn(code);
    if (exe) {
      const own = flat(code.replace(/\bstr\((\w+)\)/g, '$1').replace(/(["']--(?:frame-cap|vsync)["']\s*,\s*)([A-Za-z_]\w*)\b/g, (m, flag, name) => flag + (onlyValueIn(code, name) ?? name)));
      const held = isHeld(own);
      client(exe, held, held ? ENV_MARKER.test(own) || UNCAPPED_OR_TIMING_MARKER.test(withoutHeld(own)) : CODE_VALUE_MARKER.test(code) || UNCAPPED_OR_TIMING_MARKER.test(own) || FRAMES_MARKER.test(own), ticketed);
    }
    for (const line of shellIn(code)) scanCode(line, c, out, { dirs: [...dirs, ...c.dirs, ...everywhere], ticketed });
  }

  /** The files a piece of code names that can be read, with sed's edits made to them. */
  const filesIn = (words: string[], c: ScannedCommand) => {
    const sed = words.findIndex((w) => /(?:^|[\\/(])sed$/.test(w));
    return words.flatMap((w) => {
      const name = w.replace(/^[\s"'`(<$[{]+|[\s"'`)\]};]+$/g, '');
      const text = name && !name.startsWith('-') && canBeFile(name) ? (o.written.get(baseOf(name)) ?? readFirst(resolvePaths(name, [...c.dirs, ...everywhere], o.env, o.platform), o.readFile)?.text) : undefined;
      return text === undefined || text.includes('\0') ? [] : [sed >= 0 ? sedText(words.slice(sed + 1), text) : text];
    });
  };
  /** The text a command prints, as far as it can be told: a file's, what `echo` says, or what a pipe brought it. */
  const printed = (i: number, pipes = 0): string | undefined => {
    const c = commands[i];
    if (!c?.seg) return undefined;
    const { args, from } = redirects(c.words);
    const prog = baseOf(args[0] ?? '').toLowerCase();
    if (/^(?:echo|printf|write-output)(?:\.exe)?$/.test(prog)) return args.slice(1).filter((w) => !/^-[neE]+$/.test(w)).join(' ').replace(/\\n/g, '\n').replace(/\\(["$`])/g, '$1');
    if (/^["']/.test(c.seg) && args.length === 1) return args[0];
    const files = PRINTERS.test(prog) || FILE_TEXT.test(c.seg) ? filesIn([...args, ...from], c) : [];
    if (files.length) return files.join('\n');
    const piped = c.piped && pipes < 50 ? printed(i - 1, pipes + 1) : undefined;
    return piped !== undefined && prog === 'sed' ? sedText(args.slice(1), piped) : piped;
  };

  /** Keep the text of a script the command itself makes or edits: it runs as it then is, not as it is on disk now. */
  const keepMade = (c: ScannedCommand, i: number) => {
    const { args, to, append } = redirects(c.words);
    const prog = baseOf(args[0] ?? '').toLowerCase().replace(/\.exe$/, '');
    const files = args.slice(1).filter((w) => !w.startsWith('-') && !(o.cmd && /^\/\w$/.test(w)));
    if (/^(?:cp|mv|ln|install|copy|move|rename|ren|copy-item|move-item|rename-item|cpi|mi)$/.test(prog)) {
      const dest = files.at(-1) ?? '';
      if (files.slice(0, -1).some((f) => isClientExePath(f) || PLAYER_BINARY.test(f) || o.clients.has(baseOf(f).toLowerCase()))) o.clients.add(baseOf(dest).toLowerCase());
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

  const judge = (c: ScannedCommand, i: number, ticketed = !!o.ticketed): void => {
    const { seg, own } = c;
    // cmd's `if exist X copy X Y`: the condition starts nothing.
    if (o.cmd && /^if$/i.test(c.words[0] ?? '')) {
      const cond = /^if\s+(?:\/i\s+)?(?:not\s+)?(?:(?:exist|defined|errorlevel)\s+("[^"]*"|\S+)|("[^"]*"|\S+?)\s*(?:==|\s(?:equ|neq|lss|leq|gtr|geq)\s)\s*("[^"]*"|\S+))\s*\(?\s*/i.exec(seg);
      if (cond) {
        const then = seg.slice(cond[0].length);
        if (then) judge({ ...c, seg: then, words: tokenize(then).map((w) => fill(w, c.vars, o.env)) }, i, ticketed);
        return;
      }
    }
    const inline = (code: string, vars = c.vars, cmd = false) => scanCode(code.replace(/\\(["$`])/g, '$1'), c, out, { cmd, ticketed }, vars);

    if (PLAYER_SLOTS_LAUNCH.test(seg)) {
      player('a game player launch (`player_slots.py launch`)', ticketed);
      out.loose = true;
      if (uncapped) markLoad('an uncapped/timing game player run (`player_slots.py launch`)', ticketed);
    }
    if (PS_CODE_START.test(seg)) {
      const exe = clientExeIn(own);
      if (exe) client(exe, heldBy(c), isLoad(c), ticketed);
    }

    const { at, launcher } = programAt(c.words);
    if (at < 0) return;
    const prog = unquote(c.words[at]).replace(/[\\/]+$/, '');
    const progBase = baseOf(prog).toLowerCase();
    const { args: rest, from } = redirects(c.words.slice(at + 1));
    const runner = SCRIPT_RUNNER.test(progBase);

    // 1. A Final Factory player, or an FFU client (`ffu`, `ffu.exe`, `ffu-client`, `ffu-w9761-main.exe`, ...).
    const copied = o.clients.has(progBase);
    if (copied || PLAYER_BINARY.test(prog) || isFfuClientBinary(prog)) client(prog, heldBy(c), isLoad(c), ticketed);
    // 2. `cargo bench` or `cargo run -p ffu-client` / `--bin ffu`
    else if (progBase === 'cargo' || progBase === 'cargo.exe') {
      const sub = rest.find((x) => !x.startsWith('-') && !x.startsWith('+'))?.toLowerCase();
      if (sub === 'bench' && rest.some((x) => x === '--no-run' || x === '--help')) return;
      if (sub === 'bench') {
        markLoad('a `cargo bench` benchmark run', ticketed);
      } else if (sub === 'run' || sub === 'r') {
        const isClient = rest.some((x, k) => {
          const prev = k > 0 ? rest[k - 1] : '';
          return ((prev === '-p' || prev === '--package' || prev === '--bin') && /^ffu(?:-client)?$/i.test(x)) || /^(?:-p|--package|--bin)=ffu(?:-client)?$/i.test(x) || (/^--manifest-path(?:=|$)/.test(x) && /ffu-client[\\/]Cargo\.toml$/i.test(x.includes('=') ? x : (rest[k + 1] ?? '')));
        }) || (/[\\/]ffu-client$/i.test(c.dirs[0] ?? '') && !rest.some((x) => /^(?:-p|--package|--bin|--example|--manifest-path)(?:=|$)/.test(x)));
        if (isClient) {
          player('an FFU client launch (`cargo run` ffu-client)', ticketed);
          if (!heldBy(c)) out.loose = true;
          if (isLoad(c)) markLoad('an uncapped/frame-rate FFU client run (`cargo run` ffu-client)', ticketed);
        }
      }
    }
    // 3. A program the scan cannot name (`& $found --vsync off`), or a renamed one, given flags only the FFU client has.
    else if (!runner && !SCRIPT_EXT.test(prog) && (prog.startsWith('$') || /\.exe$/i.test(prog) || (/[\\/]/.test(prog) && !/^\/(?:usr|bin)\//.test(prog))) && !PS_OPERATOR.test(rest[0] ?? '') && (CLIENT_ONLY_MARKER.test(own) || (prog.startsWith('$') && /--headless-window\b/.test(own) && FRAMES_MARKER.test(own)))) client(prog, heldBy(c), isLoad(c), ticketed);
    // w11617: macOS `open -a FinalFactory.app`, which starts a player as its binary does.
    else if (progBase === 'open') {
      const opened = openedClient(rest, (base) => o.clients.has(base));
      if (opened) {
        player(`a game player or FFU client launch (\`open\` of \`${STEAM_RUN.test(opened) ? opened : baseOf(opened)}\`)`, ticketed);
        if (!heldBy(c)) out.loose = true;
        if (isLoad(c)) markLoad('an uncapped/timing game or FFU client run (`open`)', ticketed);
      }
      return;
    }
    // 4. `ffmpeg` screen capture
    else if (FFMPEG_BINARY.test(prog) && SCREEN_GRAB.test(seg)) markGpu('a screen capture (`ffmpeg`)', ticketed);
    // 5. `ffu-headless` load/bench/stress runs
    else if (progBase === 'ffu-headless' || progBase === 'ffu-headless.exe') {
      if (HEADLESS_LOAD_WORDS.test(own)) markLoad(`an FFU headless load/benchmark run (\`${progBase}\`)`, ticketed);
    }
    // 6. Explicit stress tools or bench scripts
    else if (STRESS_BINARIES.has(progBase.replace(/\.exe$/, ''))) markLoad(`a load/stress tool (\`${progBase}\`)`, ticketed);
    else if (BENCH_SCRIPTS.test(prog)) markLoad(`a benchmark harness (\`${progBase}\`)`, ticketed);

    // 7. Code given in the command itself: `cmd /c "..."`, `iex "..."`, `pwsh -Command "..."`, `bash -c "..."`, `python -c`.
    const inCmd = o.cmd || /^cmd(?:\.exe)?$/.test(launcher);
    if (inCmd && /\s/.test(prog)) inline([prog, ...rest].join(' '), c.vars, true);
    /** Code that is a file's text (`eval "$(cat x)"`), or what a pipe or `<` brings. */
    const fileText = (code: string, vars = c.vars) => {
      const texts = FILE_TEXT.test(code) ? filesIn(code.split(/[\s"'`,;()=[\]{}<>]+/), c) : [];
      for (const t of texts) scanCode(t, c, out, { ticketed }, vars);
    };
    const stdin = () => {
      const texts = from.length ? filesIn(from, c) : c.piped ? [printed(i - 1)] : [];
      for (const t of texts) if (t !== undefined) scanCode(t, c, out, { args: rest.filter((w) => !w.startsWith('-')), ticketed });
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
          judgeCode(next, c, [], ticketed);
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
      if (rest.includes('--test') || (code && rest.some((w) => /^(?:--check|py_compile)$/.test(w)))) return;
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
      if (script === undefined || script === '-') {
        if (!code) stdin();
        else for (const t of from.length ? filesIn(from, c) : c.piped ? [printed(i - 1)] : []) if (t !== undefined) judgeCode(t, c, [], ticketed);
      }
      if (script?.startsWith('<(')) {
        fileText(rest.join(' '));
        return;
      }
    } else if (SCRIPT_EXT.test(prog) || ((/[\\/]/.test(prog) || (inCmd && !READERS.test(progBase) && findScript(prog, c.dirs, o))) && !/\.exe$/i.test(prog) && !/^(?:\/usr)?\/s?bin\//.test(prog) && !copied && !isFfuClientBinary(prog) && !PLAYER_BINARY.test(prog))) script = prog;
    const tool = baseOf(script ?? prog).toLowerCase();
    const given = commandGivenTo(tool, scriptArgs);
    if (given.length) {
      const exclusiveSlot = ticketed || isExclusiveUnitySlotRun(tool, scriptArgs, c.words.slice(0, at), c.vars, o.env);
      judge({ ...c, words: given, seg: given.join(' ') }, i, exclusiveSlot);
      // w11866: `unity-slot run --bench exclusive -- <cmd>` has already been judged through `given` as ticketed;
      // do not fall through and re-judge its shim or inner args as an unticketed launch.
      if (exclusiveSlot) return;
    }
    // A terminal multiplexer runs the command it is given as one word.
    if (/^(?:tmux|screen|su)$/.test(progBase)) for (const w of rest) if (/\s/.test(w)) inline(w);

    // A command inside a command: `flock l bash go.sh`, `xargs ./go.sh`, `find -exec`, cmd's `for ... do` and `if exist`.
    const runs = WRAPPERS.test(progBase) || (o.cmd === true && launcher === 'if');
    const readsPiped = /^(?:xargs|parallel)$/.test(progBase) && READERS.test(baseOf(rest.find((w, k) => !w.startsWith('-') && !/^-(?:[IndPLsa]|-max-\w+|j)$/.test(rest[k - 1] ?? '')) ?? '').toLowerCase());
    if ((script || !READERS.test(progBase)) && progBase !== 'cargo' && !copied && !isFfuClientBinary(prog) && !readsPiped) {
      const into = script ? scriptArgs : rest;
      const start = /^(?:for|find)(?:\.exe)?$/.test(progBase) ? into.findIndex((w) => /^(?:do|-exec|-execdir|-ok)$/i.test(w)) + 1 : 0;
      const said = c.piped && /^(?:xargs|parallel)$/.test(progBase) ? (printed(i - 1) ?? '').split(/\s+/, 50).filter(Boolean) : [];
      const words = [...into.slice(start), ...said];
      const inner = start || (progBase !== 'for' && progBase !== 'find') ? words.findIndex((w, k) => {
        const base = baseOf(w).toLowerCase();
        if (base === 'open' && (runs || start > 0 || progBase === 'ff-leftovers')) return true;
        if (/^cmd(?:\.exe)?$/.test(base) || (SCRIPT_RUNNER.test(base) && !/^(?:source|\.)$/.test(base))) return true;
        if ((runs || start > 0) && (SCRIPT_EXT.test(w) || /^\.?\.?[\\/].*[\\/]?[\w-]+$/.test(w) && findScript(w, c.dirs, o)?.text.startsWith('#!'))) return true;
        return isClientExePath(w) && (runs || start > 0 || CLIENT_ARGS.test(words.slice(k).join(' '))) && !script;
      }) : -1;
      if (inner >= 0) judge({ ...c, words: words.slice(inner), seg: words.slice(inner).join(' ') }, i, ticketed);
    }
    if (!script) return;

    const exeArg = scriptArgs.find((w) => isGameOrFfuExeArg(w));
    const exeBase = exeArg && baseOf(exeArg);
    if (exeArg) out.gpuLaunch ??= `a script launching \`${exeBase}\``;
    const noPlayer = startsNoPlayer(baseOf(script).toLowerCase(), scriptArgs);
    const playerArg = noPlayer || UNITY_EDITOR.test(progBase) ? undefined : scriptArgs.find((w) => isGameOrFfuExeArg(w) && !isCheckoutPath(w));
    if (playerArg) out.playerLaunch ??= `a script launching \`${baseOf(playerArg)}\``;
    if (BENCH_SCRIPTS.test(script)) {
      markLoad(`a benchmark harness (\`${path.basename(script)}\`)`, ticketed);
      return;
    }
    const dirs = [...c.dirs, ...everywhere, ...(o.file ? [path.dirname(o.file)] : [])];
    // A loop's variable holds each of its scripts.
    const hits = [script, ...(/\s/.test(script) ? script.split(/\s+/).filter((w) => SCRIPT_EXT.test(w)) : [])].flatMap((name) => findScript(name, dirs, o) ?? []);
    const base = baseOf(script);
    const exeRun = (isTicketed = ticketed) => {
      if (exeArg && isLoad(c)) markLoad(`a script running uncapped/timing \`${exeBase}\``, isTicketed);
    };
    if (!hits.length) {
      if (exeArg && !ticketed) out.unticketedGpu ??= `a script launching \`${exeBase}\``;
      exeRun();
      // It cannot be read: what it is given says whether it runs a client. Refusing every such script would stop ordinary work.
      if ((exeArg && isClientExePath(exeArg)) || (runner && CLIENT_ARGS.test(own))) {
        const what = `a script given a client's flags (\`${base}\`)`;
        markGpu(what, ticketed);
        if (playerArg || (!noPlayer && CLIENT_ARGS.test(own))) out.playerLaunch ??= what;
        if (!heldBy(c)) {
          out.loose = true;
          markLoad(`a client run by a script the guard cannot read (\`${base}\`)`, ticketed);
        }
      }
      return;
    }
    for (const hit of hits) {
      // The same script with other arguments, or edited since, is another run.
      const file = `${hit.file.replace(/\\/g, '/').toLowerCase()} ${hit.text.length}`;
      const key = `${file} ${scriptArgs.join(' ')}`;
      if (visited.has(key) || (visited.size > 400 && visited.has(file))) continue;
      visited.add(key).add(file);
      const child: Found = {};
      scanCode(hit.text, c, child, { file: hit.file, args: scriptArgs, cmd: /\.(?:cmd|bat)$/i.test(hit.file), ticketed });
      const via = ` (via ${baseOf(hit.file)})`;
      if (child.playerLaunch && !noPlayer) out.playerLaunch ??= child.playerLaunch + via;
      if (child.loose) out.loose = true;
      if (child.gpuLaunch) {
        out.gpuLaunch ??= child.gpuLaunch + via;
        if (child.unticketedGpu && !ticketed) out.unticketedGpu ??= child.unticketedGpu + via;
        // A script whose every client is held to a rate answers here only for the environment it is given.
        if (child.loose ? uncapped : envMarked) markLoad(`an uncapped/timing run${via}`, ticketed || (!child.unticketedGpu && !child.unticketedLoad));
      } else {
        if (exeArg && !ticketed) out.unticketedGpu ??= `a script launching \`${exeBase}\``;
        exeRun();
      }
      if (child.loadOrUncapped) {
        out.loadOrUncapped ??= child.loadOrUncapped + via;
        if (child.unticketedLoad && !ticketed) out.unticketedLoad ??= child.unticketedLoad + via;
      }
      // Given a client and holding an uncapped flag of its own: it runs one, however it builds the command.
      else if (exeArg && isClientExePath(exeArg) && (!child.gpuLaunch || child.loose)) {
        const texts = CODE_EXT.test(hit.file) ? [hit.text] : hit.text.replace(/\\\r?\n/g, ' ').split('\n');
        if (texts.some((t) => CLIENT_ONLY_MARKER.test(withoutHeld(flat(t)).replace(/\$\w*/g, ''))) || CODE_VALUE_MARKER.test(hit.text)) {
          markLoad(`an uncapped/frame-rate run of \`${exeBase}\`${via}`, ticketed || (!!child.gpuLaunch && !child.unticketedGpu && !child.unticketedLoad));
        }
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
/** `python - <<EOF`: its lines are Python, not commands, so they are read as the script they are. */
function takeCode(text: string, written: Map<string, string>): string {
  if (!text.includes('<<')) return text;
  return text.replace(/\r\n/g, '\n').replace(HEREDOC, (m, lead: string, before: string, _q: string, _delim: string, after: string, body: string) => {
    const runner = /(?:^|[\s;&|(\\/])(python[\d.]*|py|node|bun|deno|tsx)(?:\.exe)?["']?(?:\s[^;|&]*)?$/i.exec(before);
    if (!runner) return m;
    const name = `heredoc-${written.size}${/^py/i.test(runner[1]) ? '.py' : '.js'}`;
    written.set(name, body);
    return `${lead}${before}${after}\n${runner[1]} ${name}`;
  });
}
const HEREDOC_LEFT = /\b(?:cat|tee)\b[^\n]*<</;

const MAX_SCRIPT_BYTES = 1_000_000;
/** The most one check does: it runs before every shell command. A command that needs more is refused, not passed (tooLong). */
const MAX_COMMANDS = 20_000;
const MAX_LOOKUPS = 6_000;
/** How many of the folders a command enters a script is looked for in, the one it stands in first. */
const MAX_DIRS = 40;
/** The letters copied out of brackets within brackets. */
const MAX_NESTED = 5_000_000;
const MAX_DEPTH = 12;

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
  const budget: Budget = { commands: MAX_COMMANDS };
  const seen = new Map<string, string | undefined>();
  const readOnce = (p: string) => {
    if (!seen.has(p)) {
      if (seen.size >= MAX_LOOKUPS) {
        budget.over = true;
        return undefined;
      }
      seen.set(p, readFile(p));
    }
    return seen.get(p);
  };
  const out: Found = {};
  const env = Object.fromEntries(Object.entries(o.env ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const written = new Map<string, string>();
  // cygpath's `-m` is no commit message, whose text is taken out.
  const said = cmd.replace(/\b(cygpath|wslpath)((?:\s+-\w+)*?)\s+-m\b/g, '$1$2 -w');
  scanText(takeStoredText(said, written), { platform, dirs: o.cwd ? [o.cwd] : [], env, readFile: readOnce, written, clients: new Set(), budget }, 0, new Set(), out, new Map());
  const unticketed = out.unticketedLoad ?? out.unticketedGpu;
  delete out.loose;
  delete out.unticketedGpu;
  delete out.unticketedLoad;
  if (unticketed) out.unticketed = unticketed;
  if (budget.over) out.tooLong = true;
  return out;
}

const SCALE_GUIDANCE =
  'Measure on a permitted computer instead (call mcp__machine__timed_place or hand back to your orchestrator to move the run) and scale the numbers for this machine, labeling scaled numbers as estimates.';

const NO_PLAYERS_GUIDANCE =
  'What still works here: the Unity editor (play mode included), `cargo build` and `cargo test`, headless FFU (`ffu-headless`, `ffu-server`), and stopping a player that already runs. Run the player on another computer: hand that step back to your orchestrator.';

const HELD_GUIDANCE =
  'A run that is not a measurement is allowed when it is held to a rate: `--vsync off --frame-cap 60` (the cap does nothing without `--vsync off`), written out where the client is started. To film, connect to a server: `--connect <addr> --clip out.mp4 --seconds <n>` paces itself.';

/**
 * w9771: PreToolUse shell check for `noGpuWork`, `noLoadTests`, the `noPlayers` hold (w11617), and post-refusal unticketed runs.
 * Returns a refusal string, or undefined when the command is allowed.
 */
export function checkWorkBarsLaunch(
  cmd: string,
  o: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    workBars?: () => ShellBars | undefined;
    benchRefusal?: () => BenchRefusalMark | undefined;
    ownHold?: () => string | undefined;
    readFile?: (p: string) => string | undefined;
    /** Whose paths the command uses; this computer's unless a test says otherwise. */
    platform?: NodeJS.Platform;
  },
): string | undefined {
  const bars = o.workBars?.();
  const refusal = o.benchRefusal?.();
  if (!bars?.noGpuWork && !bars?.noLoadTests && !bars?.noPlayers && !refusal) return undefined;

  let workload: DetectedWorkload;
  try {
    workload = detectWorkload(cmd, { cwd: o.cwd, env: o.env, readFile: o.readFile, platform: o.platform });
  } catch (e) {
    // A hook that throws lets the command run.
    if (!(e instanceof RangeError)) throw e;
    workload = { tooLong: true };
  }
  if (!workload.gpuLaunch && !workload.loadOrUncapped && !workload.tooLong) return undefined;

  if (bars?.noGpuWork && workload.gpuLaunch) {
    return `Refused (w9771): this machine has noGpuWork ON (${bars.noGpuWork}). ${workload.gpuLaunch[0].toUpperCase()}${workload.gpuLaunch.slice(1)} cannot run here, even when the brief names this machine. ${SCALE_GUIDANCE}`;
  }
  if (bars?.noPlayers && workload.playerLaunch) {
    return `Refused (w11617): this machine has the noPlayers hold ON (${bars.noPlayers}). ${workload.playerLaunch[0].toUpperCase()}${workload.playerLaunch.slice(1)} cannot run here, even when the brief names this machine. ${NO_PLAYERS_GUIDANCE}`;
  }
  if (bars?.noLoadTests && workload.loadOrUncapped) {
    return `Refused (w9771): this machine has noLoadTests ON (${bars.noLoadTests}). ${workload.loadOrUncapped[0].toUpperCase()}${workload.loadOrUncapped.slice(1)} cannot run here, even when the brief names this machine. ${SCALE_GUIDANCE} ${HELD_GUIDANCE}`;
  }
  if (workload.tooLong && (bars?.noGpuWork || bars?.noLoadTests || bars?.noPlayers || !o.ownHold?.())) {
    const why = bars?.noLoadTests ? 'noLoadTests ON' : bars?.noGpuWork ? 'noGpuWork ON' : bars?.noPlayers ? 'the noPlayers hold ON' : "this session's exclusive bench lock refused";
    return `Refused (w11053): this machine has ${why}, and this command is too long to check for a client launch, so nothing past the first ${MAX_COMMANDS.toLocaleString('en-US')} commands or ${MAX_LOOKUPS.toLocaleString('en-US')} files was read. Nothing in it is known to be wrong: split it into smaller commands, or write its data to a file first, and run those.`;
  }
  if (refusal && !o.ownHold?.() && workload.unticketed) {
    return `Refused (w9771): this session's exclusive bench lock was refused on this machine (${refusal.reason}), so ${workload.unticketed} cannot run unticketed here — do not strip or bypass the bench lock. ${SCALE_GUIDANCE}`;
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
