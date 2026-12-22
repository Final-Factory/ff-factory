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
 * Normal CPU builds and unit tests (`cargo build`, `cargo test`, `ffu-slot`, `git`, `grep`) pass unaffected.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BenchRefusalMark } from '../machine/benchLock.ts';
import type { WorkBars } from '../shared/workSettings.ts';
import { expandVars, splitCommands } from './guard.ts';

const LAUNCHERS = new Set(['env', 'nohup', 'time', 'nice', 'ionice', 'setsid', 'exec', 'command', 'builtin', 'sudo', 'start', 'call', 'cmd', 'cmd.exe', 'start-process', '&']);
const SCRIPT_RUNNERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'python', 'python3', 'py', 'pwsh', 'powershell', 'powershell.exe', 'source', '.']);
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

/** Uncapped frame-rate, vsync-off, or frame-timing markers on a game/FFU run or script. */
const UNCAPPED_OR_TIMING_MARKER =
  /(?:--uncapped\b|--no-vsync\b|--vsync(?:=|\s+)(?:off|false|0)\b|--present-mode(?:=|\s+)immediate\b|--(?:max-fps|fps|frame-cap)(?:=|\s+)0\b|\bFFU_FRAME_TRACE\b|\bFFU_VSYNC=0\b|\bFFU_PRESENT_MODE=immediate\b|--frames\s+\d+\s+--stats\b|--seconds\s+\d+\b)/i;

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

function resolveScriptPath(raw: string, cwd: string | undefined, env: Record<string, string | undefined> | undefined): string[] {
  const expanded = expandVars(raw, env);
  if (!expanded) return [];
  const candidates: string[] = [];
  const norm = /^\/([a-zA-Z])\//.test(expanded) ? `${expanded[1]}:${expanded.slice(2)}` : expanded;
  if (/^[a-zA-Z]:[\\/]/.test(norm) || norm.startsWith('/')) {
    candidates.push(norm);
    // On Windows Git Bash, `/tmp/...` maps to `$TMPDIR/...`.
    if (norm.startsWith('/tmp/') && env?.TMPDIR) {
      candidates.push(path.join(env.TMPDIR, norm.slice('/tmp/'.length)));
    }
  } else if (cwd) {
    candidates.push(path.join(cwd, norm));
  }
  return candidates;
}

const SCRIPT_EXT = /\.(?:sh|bash|zsh|py|ps1|cmd|bat)$/i;

function readFirst(paths: string[], readFile: (p: string) => string | undefined): { file: string; text: string } | undefined {
  for (const p of paths) {
    const text = readFile(p);
    if (text !== undefined) return { file: p, text };
  }
  return undefined;
}

function scanText(
  text: string,
  o: { cwd?: string; env?: Record<string, string | undefined>; readFile: (p: string) => string | undefined },
  depth: number,
  visited: Set<string>,
  out: DetectedWorkload,
  parentVars: ReadonlyMap<string, string> = new Map(),
): void {
  const vars = new Map(parentVars);
  const fullHasUncapped = UNCAPPED_OR_TIMING_MARKER.test(text);
  const nestedScripts: { path: string; cwd?: string }[] = [];

  for (const rawSeg of splitCommands(text)) {
    const seg = rawSeg.trim();
    if (!seg || seg.startsWith('#')) continue;
    const words = tokenize(seg);
    if (!words.length) continue;

    // Track simple shell variable assignments (`EXE=/tmp/w9761/bin/ffu-w9761-main.exe`, `export EXE=...`).
    let idx = 0;
    if (words[0] === 'export' || words[0] === 'local') idx = 1;
    while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx])) {
      const eq = words[idx].indexOf('=');
      const k = words[idx].slice(0, eq);
      const v = unquote(words[idx].slice(eq + 1));
      vars.set(k, v);
      idx++;
    }
    if (idx >= words.length) continue;

    if (PLAYER_SLOTS_LAUNCH.test(seg)) {
      out.gpuLaunch ??= 'a game player launch (`player_slots.py launch`)';
      if (fullHasUncapped || UNCAPPED_OR_TIMING_MARKER.test(seg)) out.loadOrUncapped ??= 'an uncapped/timing game player run (`player_slots.py launch`)';
    }

    // Find the program word past launchers, env assignments, and `timeout [-s SIG] <dur>`.
    let underTimeout = false;
    let progIdx = -1;
    for (let i = idx; i < words.length; i++) {
      const w = unquote(words[i]);
      const lower = w.toLowerCase();
      if (!w || w === '""') continue;
      if (LAUNCHERS.has(lower) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue;
      if (lower === 'timeout' || lower === 'gtimeout') {
        underTimeout = true;
        continue;
      }
      if (underTimeout && (w.startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(w) || /^(?:SIG)?[A-Z]+$/.test(w))) continue;
      if (w.startsWith('-')) continue;
      progIdx = i;
      break;
    }
    if (progIdx < 0) continue;

    const rawProg = unquote(words[progIdx]);
    const varMatch = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(rawProg);
    const prog = varMatch && vars.has(varMatch[1]) ? vars.get(varMatch[1])! : rawProg;
    const progBase = (prog.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '').toLowerCase();
    const rest = words.slice(progIdx + 1);

    // 1. Direct Final Factory player binary
    if (PLAYER_BINARY.test(prog.replace(/[\\/]+$/, ''))) {
      out.gpuLaunch ??= `a game player launch (\`${progBase}\`)`;
      if (fullHasUncapped || UNCAPPED_OR_TIMING_MARKER.test(seg)) out.loadOrUncapped ??= `an uncapped/timing game player run (\`${progBase}\`)`;
    }
    // 2. Direct FFU client binary (`ffu`, `ffu.exe`, `ffu-client`, `ffu-w9761-main.exe`, ...)
    else if (isFfuClientBinary(prog)) {
      out.gpuLaunch ??= `an FFU client launch (\`${progBase}\`)`;
      if (fullHasUncapped || UNCAPPED_OR_TIMING_MARKER.test(seg)) out.loadOrUncapped ??= `an uncapped/frame-rate FFU client run (\`${progBase}\`)`;
    }
    // 3. `cargo bench` or `cargo run -p ffu-client` / `--bin ffu`
    else if (progBase === 'cargo' || progBase === 'cargo.exe') {
      const sub = rest.find((x) => !x.startsWith('-') && !x.startsWith('+'))?.toLowerCase();
      if (sub === 'bench') {
        out.loadOrUncapped ??= 'a `cargo bench` benchmark run';
      } else if (sub === 'run') {
        const isClient = rest.some((x, i) => {
          const prev = i > 0 ? rest[i - 1] : '';
          return (
            ((prev === '-p' || prev === '--package' || prev === '--bin') && /^ffu(?:-client)?$/i.test(x)) ||
            /^(?:-p|--package|--bin)=ffu(?:-client)?$/i.test(x)
          );
        });
        if (isClient) {
          out.gpuLaunch ??= 'an FFU client launch (`cargo run` ffu-client)';
          if (fullHasUncapped || UNCAPPED_OR_TIMING_MARKER.test(seg)) out.loadOrUncapped ??= 'an uncapped/frame-rate FFU client run (`cargo run` ffu-client)';
        }
      }
    }
    // 4. `ffmpeg` screen capture
    else if (FFMPEG_BINARY.test(prog.replace(/[\\/]+$/, '')) && SCREEN_GRAB.test(seg)) {
      out.gpuLaunch ??= 'a screen capture (`ffmpeg`)';
    }
    // 5. `ffu-headless` load/bench/stress runs
    else if (progBase === 'ffu-headless' || progBase === 'ffu-headless.exe') {
      if (HEADLESS_LOAD_WORDS.test(seg)) out.loadOrUncapped ??= `an FFU headless load/benchmark run (\`${progBase}\`)`;
    }
    // 6. Explicit stress tools or bench scripts
    else if (STRESS_BINARIES.has(progBase.replace(/\.exe$/, ''))) {
      out.loadOrUncapped ??= `a load/stress tool (\`${progBase}\`)`;
    } else if (BENCH_SCRIPTS.test(prog)) {
      out.loadOrUncapped ??= `a benchmark harness (\`${progBase}\`)`;
    }

    // 7. Invoked scripts (`bash legs1.sh`, `sh leg.sh ... ffu-w9761-main.exe`, `./run.sh`, `python run.py`, `pwsh run.ps1`)
    if (SCRIPT_RUNNERS.has(progBase)) {
      let scriptWord: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const w = rest[i];
        if (w === '-c' || w === '-Command' || w === '-EncodedCommand') break;
        if (w === '-File' || w === '-f') {
          scriptWord = rest[i + 1];
          break;
        }
        if (w.startsWith('-')) continue;
        scriptWord = w;
        break;
      }
      // Check if an FFU/game executable is passed as an argument to the script (e.g. `bash leg.sh base 30 /tmp/.../ffu-w9761-main.exe`).
      const exeArg = rest.find((w) => w !== scriptWord && isGameOrFfuExeArg(w));
      if (exeArg) {
        const exeBase = exeArg.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? exeArg;
        out.gpuLaunch ??= `a script launching \`${exeBase}\``;
        if (fullHasUncapped || UNCAPPED_OR_TIMING_MARKER.test(seg)) {
          out.loadOrUncapped ??= `a script running uncapped/timing \`${exeBase}\``;
        }
      }
      if (scriptWord && depth < 3) {
        if (BENCH_SCRIPTS.test(scriptWord)) out.loadOrUncapped ??= `a benchmark harness (\`${path.basename(scriptWord)}\`)`;
        else nestedScripts.push({ path: scriptWord, cwd: o.cwd });
      }
    } else if (depth < 3 && SCRIPT_EXT.test(prog) && (/[\\/]/.test(prog) || prog.startsWith('.'))) {
      const exeArg = rest.find((w) => isGameOrFfuExeArg(w));
      if (exeArg) {
        const exeBase = exeArg.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? exeArg;
        out.gpuLaunch ??= `a script launching \`${exeBase}\``;
        if (fullHasUncapped || UNCAPPED_OR_TIMING_MARKER.test(seg)) {
          out.loadOrUncapped ??= `a script running uncapped/timing \`${exeBase}\``;
        }
      }
      nestedScripts.push({ path: prog, cwd: o.cwd });
    }
  }

  for (const s of nestedScripts) {
    const hit = readFirst(resolveScriptPath(s.path, s.cwd, o.env), o.readFile);
    if (!hit) continue;
    const key = hit.file.replace(/\\/g, '/').toLowerCase();
    if (visited.has(key)) continue;
    visited.add(key);
    const childOut: DetectedWorkload = {};
    scanText(hit.text, { ...o, cwd: path.dirname(hit.file) }, depth + 1, visited, childOut, vars);
    if (childOut.gpuLaunch) {
      out.gpuLaunch ??= `${childOut.gpuLaunch} (via ${path.basename(hit.file)})`;
      if (fullHasUncapped) out.loadOrUncapped ??= `an uncapped/timing run via ${path.basename(hit.file)}`;
    }
    if (childOut.loadOrUncapped) {
      out.loadOrUncapped ??= `${childOut.loadOrUncapped} (via ${path.basename(hit.file)})`;
    }
  }
}

/** Detect game/FFU GPU launches and uncapped/load/bench runs in a shell command and its invoked scripts. */
export function detectWorkload(
  cmd: string,
  o: { cwd?: string; env?: Record<string, string | undefined>; readFile?: (p: string) => string | undefined } = {},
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
  scanText(cmd, { cwd: o.cwd, env: o.env, readFile }, 0, new Set(), out);
  return out;
}

const SCALE_GUIDANCE =
  'Measure on a permitted timing machine instead (call mcp__machine__timed_place or hand back to your orchestrator to move the run) and scale the numbers for this machine, labeling scaled numbers as estimates.';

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
