// w9813: a worker's Bash command that would fan GitHub calls out in parallel on the shared account is refused before it runs.
// On 2026-12-18 at 14:38 UTC one worker's Python script read the jobs of ~2,400 runs with eight threads through urllib (past
// gh and its shim): GitHub's per-minute limit refused every caller of lothsahn's token for ten minutes, the portal's CI waits
// paused and two merges were refused, with 4,486 of the hour's 5,000 calls still left. The throttle (server/ghThrottleHub.ts)
// paces gh; this catches what goes around it: threads, process pools, asyncio, Promise.all, `xargs -P`, GNU parallel and
// `gh … &` in a loop, in the command itself or in the script file it runs. The refusal points at ff-runs.
import fs from 'node:fs';
import path from 'node:path';

/** Something that runs calls at once: threads or processes, async gathers, xargs -P, GNU parallel. */
const PARALLEL = /\bThreadPoolExecutor\b|\bProcessPoolExecutor\b|\bconcurrent\.futures\b|\bmultiprocessing\b|\bthreading\.Thread\b|\basyncio\.gather\b|\baiohttp\b|\bhttpx\.AsyncClient\b|\bPromise\.(all|allSettled|any)\s*\(|\bxargs\b[^\n|;]*\s-P\s*\d*|\bparallel\s+[^\n]*\bgh\b|\bStart-Job\b|\bForEach-Object\s+-Parallel\b/;
/** Calls to GitHub's API: its host, the gh CLI as a subprocess, or a GitHub client library. */
const GITHUB = /api\.github\.com|["'`]gh["'`]|\bgh\s+(api|run|pr|issue|repo|release|workflow|search)\b|\bPyGithub\b|\bfrom github import\b|\bOctokit\b|\b@octokit\//;
/** `gh …&` (a call sent to the background) inside a loop. */
const BACKGROUND_GH = /\b(for|while)\b[\s\S]*\bgh\s+\S[^\n;]*[^&]&(\s|;|$)[\s\S]*\bdone\b/;

/** The script files a command runs, as written (quotes off): `python x.py`, `node y.mjs`, `bash z.sh`, `./a.sh`. */
export function scriptsOf(command: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(/(?:^|[\s;&|(])["']?((?:[A-Za-z]:)?[^\s"';&|()<>]+\.(?:py|mjs|cjs|js|ts|sh|ps1|rb|pl))["']?(?=[\s;&|)]|$)/g)) out.push(m[1]);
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
    if (PARALLEL.test(t.text) && GITHUB.test(t.text)) return `Refused (w9813): ${t.where === 'the command' ? 'this command' : t.where} calls GitHub in parallel (${PARALLEL.exec(t.text)![0].trim()}). ${FAN_OUT_FIX}`;
  }
  return undefined;
}
