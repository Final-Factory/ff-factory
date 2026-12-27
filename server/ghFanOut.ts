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
/** The program is in the command (`-c`, `-e`) or comes on standard input (`-`): the words after it are its arguments. */
const GIVEN_HERE = /^(?:-[a-z]*c|-p?e|-p|--eval|--print|-)$/;

/**
 * The files an interpreter given `args` runs: what it loads first and its script; with `--test` every file named. The words
 * after the script are its arguments, and nothing runs those (w11665).
 */
function interpreted(args: readonly string[], inline: boolean): string[] {
  const out: string[] = [];
  const all = args.includes('--test');
  for (let i = 0; i < args.length; i++) {
    const load = LOADS.exec(args[i]);
    if (load) {
      const f = load[1] ?? args[++i] ?? '';
      if (SCRIPT.test(f)) out.push(f);
    } else if (inline && GIVEN_HERE.test(args[i])) break;
    else if (SCRIPT.test(args[i]) && !args[i].startsWith('-')) {
      out.push(args[i]);
      if (!all) break;
    }
  }
  return out;
}

/**
 * The script files a command runs, as written (quotes off): the program of a simple command (`./a.sh`), or a script handed to
 * an interpreter (`python x.py`, `node --import ./t.ts y.ts`, `uv run --with x python3 z.py`). A script only named as an
 * argument (`grep -n x machine/daemon.ts`, `cat a.py`) is not run, so it is not read.
 */
export function scriptsOf(command: string): string[] {
  const out: string[] = [];
  const steps = shellSteps(command)?.filter((s) => !s.data && !s.scope).map((s) => s.words);
  // A command that does not parse is split at its separators and spaces.
  for (const words of steps ?? command.split(/&&|\|\||[;&|\n()]/).map((seg) => seg.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, '')).filter(Boolean))) {
    let i = 0;
    while (i < words.length && /^\w+=/.test(words[i])) i++;
    // Past wrappers and their options (`timeout 60`, `uv run -q --with pillow`) to the program.
    for (let wrapped = false; i < words.length; ) {
      const w = words[i];
      if (WRAPPER.test(w)) wrapped = true;
      else if (!wrapped || !(w.startsWith('-') || /^\d+(\.\d+)?[smhd]?$/.test(w))) break;
      i += wrapped && VALUED.test(w) ? 2 : 1;
    }
    const program = words[i];
    if (!program) continue;
    const name = program.replace(/\\/g, '/').split('/').pop()!.replace(/\.exe$/i, '');
    if (SCRIPT.test(program)) out.push(program);
    else if (INTERPRETER.test(name)) out.push(...interpreted(words.slice(i + 1), !/^(?:bash|sh|zsh)$/i.test(name)));
  }
  return [...new Set(out)];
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
  for (const s of scriptsOf(command)) {
    // A test file holds fan-outs as its data (ghFanOut.test.ts holds the 2026-12-18 script): running it calls nothing.
    if (/\.test\.[cm]?[jt]s$/i.test(s)) continue;
    const f = resolveScript(s, env, cwd);
    const text = f ? read(f) : undefined;
    if (text) out.push({ where: s, text });
  }
  return out;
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
