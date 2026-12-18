// w9813: `ff-runs`, a worker's one way to read a repository's CI run history (and the jobs of those runs) without fanning
// out gh or API calls on the shared GitHub account. The portal reads it once, page after page in the throttle's bulk lane,
// and keeps it (server/ghThrottleHub.ts gh_runs, gh_jobs): six workers asking for the same history make one read, and a
// finished run's jobs are read once for good. With no daemon to ask (a person's own shell) it reads one page after another
// with gh itself.
//
//   ff-runs -R Final-Factory/FinalFactory [-w ci.yml] [-b main] [-e pull_request] [-s completed] [-c <sha>]
//           [--created '>=2026-12-01'] [-L 400] [--jobs] [--fresh] [--tsv]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { rpcAvailable, rpcCall, RpcRefused } from './daemonRpc.ts';
import { isMainModule } from './isMain.ts';

export const USAGE = `usage: ff-runs -R <owner/repo> [-w <workflow file or id>] [-b <branch>] [-e <event>] [-s <status>] [-c <head sha>]
               [--created <range>] [-L <limit, up to 1000>] [--jobs] [--fresh] [--tsv]
Reads a repository's Actions runs (and with --jobs, each run's jobs) once through FF Factory's GitHub throttle and its cache
(w9813). Use it instead of gh run list loops, per-run gh api calls or scripts with threads: they trip GitHub's per-minute
limit on the shared account and the portal's merges stop.
Prints JSON ({"runs":[...],"jobs":{"<run id>":[...]}}), or with --tsv one line per run (id, workflow, branch, event, status,
conclusion, created, started, updated, sha).`;

export interface RunsArgs {
  repo: string;
  workflow?: string;
  branch?: string;
  event?: string;
  status?: string;
  headSha?: string;
  created?: string;
  limit: number;
  jobs: boolean;
  fresh: boolean;
  tsv: boolean;
}

export function parseRunsArgs(argv: readonly string[]): RunsArgs | { error: string } {
  const a: Partial<RunsArgs> = { limit: 100, jobs: false, fresh: false, tsv: false };
  const flags: Record<string, keyof RunsArgs> = { '-R': 'repo', '--repo': 'repo', '-w': 'workflow', '--workflow': 'workflow', '-b': 'branch', '--branch': 'branch', '-e': 'event', '--event': 'event', '-s': 'status', '--status': 'status', '-c': 'headSha', '--commit': 'headSha', '--created': 'created', '-L': 'limit', '--limit': 'limit' };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--jobs') a.jobs = true;
    else if (x === '--fresh') a.fresh = true;
    else if (x === '--tsv') a.tsv = true;
    else if (x === '-h' || x === '--help') return { error: USAGE };
    else if (flags[x]) {
      const v = argv[++i];
      if (v === undefined) return { error: `${x} needs a value\n${USAGE}` };
      if (flags[x] === 'limit') a.limit = Math.max(1, Math.min(Number(v) || 100, 1000));
      else (a as Record<string, unknown>)[flags[x]] = v;
    } else return { error: `unknown argument ${x}\n${USAGE}` };
  }
  if (!a.repo || !/^[\w.-]+\/[\w.-]+$/.test(a.repo)) return { error: `-R <owner/repo> is required\n${USAGE}` };
  return a as RunsArgs;
}

type RunRow = Record<string, unknown> & { id: number };

export interface RunsDeps {
  rpc?: (op: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  gh: (args: string[]) => { code: number; out: string; err: string };
  write: (s: string) => void;
  warn: (s: string) => void;
}

const query = (a: RunsArgs) => ({
  repo: a.repo,
  ...(a.workflow ? { workflow: a.workflow } : {}),
  ...(a.branch ? { branch: a.branch } : {}),
  ...(a.event ? { event: a.event } : {}),
  ...(a.status ? { status: a.status } : {}),
  ...(a.headSha ? { headSha: a.headSha } : {}),
  ...(a.created ? { created: a.created } : {}),
  limit: a.limit,
});

/** One page after another with gh itself (the shim throttles each): for a shell with no daemon to ask. */
function runsByGh(a: RunsArgs, d: RunsDeps): RunRow[] {
  const out: RunRow[] = [];
  for (let page = 1; out.length < a.limit && page <= 10; page++) {
    const p = new URLSearchParams({ per_page: '100', page: String(page) });
    if (a.branch) p.set('branch', a.branch);
    if (a.event) p.set('event', a.event);
    if (a.status) p.set('status', a.status);
    if (a.headSha) p.set('head_sha', a.headSha);
    if (a.created) p.set('created', a.created);
    const base = a.workflow ? `repos/${a.repo}/actions/workflows/${encodeURIComponent(a.workflow)}/runs` : `repos/${a.repo}/actions/runs`;
    const r = d.gh(['api', `${base}?${p.toString()}`]);
    if (r.code !== 0) throw new Error(`gh api failed: ${r.err.trim().split('\n')[0]}`);
    const runs = (JSON.parse(r.out) as { workflow_runs?: RunRow[] }).workflow_runs ?? [];
    out.push(...runs);
    if (runs.length < 100) break;
  }
  return out.slice(0, a.limit);
}

function jobsByGh(a: RunsArgs, ids: number[], d: RunsDeps): Record<string, unknown[]> {
  const jobs: Record<string, unknown[]> = {};
  for (const id of ids) {
    const r = d.gh(['api', `repos/${a.repo}/actions/runs/${id}/jobs?per_page=100`]);
    if (r.code !== 0) throw new Error(`gh api failed: ${r.err.trim().split('\n')[0]}`);
    jobs[id] = (JSON.parse(r.out) as { jobs?: unknown[] }).jobs ?? [];
  }
  return jobs;
}

export async function runsMain(argv: readonly string[], d: RunsDeps): Promise<number> {
  const a = parseRunsArgs(argv);
  if ('error' in a) {
    d.warn(a.error);
    return a.error === USAGE ? 0 : 2;
  }
  let runs: RunRow[];
  let jobs: Record<string, unknown[]> | undefined;
  let viaPortal = !!d.rpc;
  try {
    if (d.rpc) {
      try {
        runs = (await d.rpc('gh/runs', { ...query(a), ...(a.fresh ? { fresh: true } : {}) })).runs as RunRow[];
      } catch (e) {
        // A portal from before w9813 has no gh_runs: read it here, page by page.
        if (!(e instanceof RpcRefused) || !/not available/.test(e.message)) throw e;
        viaPortal = false;
        runs = runsByGh(a, d);
      }
    } else runs = runsByGh(a, d);
    if (a.jobs) {
      const ids = runs.map((r) => r.id);
      jobs = {};
      // The portal takes up to 200 runs a call; it reads them one after another and keeps finished runs' jobs.
      for (let i = 0; i < ids.length; i += 200) Object.assign(jobs, viaPortal ? ((await d.rpc!('gh/jobs', { repo: a.repo, runs: ids.slice(i, i + 200) })).jobs as Record<string, unknown[]>) : jobsByGh(a, ids.slice(i, i + 200), d));
    }
  } catch (e) {
    d.warn(`ff-runs: ${(e as Error).message}`);
    return 1;
  }
  if (a.tsv) {
    for (const r of runs) d.write(`${[r.id, r.path ?? r.name, r.head_branch, r.event, r.status, r.conclusion ?? '', r.created_at, r.run_started_at, r.updated_at, r.head_sha].join('\t')}\n`);
    return 0;
  }
  d.write(`${JSON.stringify({ runs, ...(jobs ? { jobs } : {}) })}\n`);
  return 0;
}

/** Write the ff-runs shims (sh for Git Bash and macOS/Linux, .cmd for PowerShell) into the agents' bin folder. */
export function installRunsShim(bin: string, node = process.execPath, nodeArgs = process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), script = import.meta.filename): void {
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const q = (s: string) => `"${s.replace(/(["$`\\])/g, '\\$1')}"`;
  fs.mkdirSync(bin, { recursive: true });
  const sh = path.join(bin, 'ff-runs');
  fs.writeFileSync(`${sh}.tmp`, `#!/bin/sh\n# FF Factory: a repository's CI run history through the GitHub throttle's cache (machine/ghRuns.ts, w9813).\nexec ${[fwd(node), ...nodeArgs, fwd(script)].map(q).join(' ')} "$@"\n`);
  fs.chmodSync(`${sh}.tmp`, 0o755);
  fs.renameSync(`${sh}.tmp`, sh);
  fs.writeFileSync(`${sh}.cmd`, `@echo off\r\nrem FF Factory: CI run history through the GitHub throttle (machine/ghRuns.ts, w9813).\r\n${[node, ...nodeArgs, script].map((s) => `"${s}"`).join(' ')} %*\r\n`);
}

const GH_SHIM_SCRIPT = path.join(path.dirname(import.meta.filename), 'ghApp.ts');

if (isMainModule(import.meta.filename)) {
  const deps: RunsDeps = {
    ...(rpcAvailable(process.env) ? { rpc: (op: string, body: Record<string, unknown>) => rpcCall(op, body, process.env, 10 * 60_000) } : {}),
    gh: (args) => {
      // Through the gh shim, so a fallback read is throttled too.
      const r = spawnSync(process.execPath, [...process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), GH_SHIM_SCRIPT, 'gh', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60_000 });
      return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
    },
    write: (s) => void process.stdout.write(s),
    warn: (s) => void process.stderr.write(`${s}\n`),
  };
  runsMain(process.argv.slice(2), deps).then(
    (c) => process.exit(c),
    (e: unknown) => {
      process.stderr.write(`ff-runs: ${(e as Error).message}\n`);
      process.exit(2);
    },
  );
}
