/**
 * w11479: `ff-pr merge`'s clash check, after CI is green and before `gh pr merge`: the pull request's diff against the trunk's
 * since its green gate run was created, by server/clashCheck.ts, from the checkout's own git (no GitHub API call).
 * Flagged: not merged once; the worker merges the trunk in and waits for one more gate run. The clone's git config remembers
 * the head it was flagged at (`ff-pr.clash<n>`), so the head after it merges whatever the check says. The portal holds the
 * switch (live config ciClashCheck) and the log, through the daemon (`pr/clash`). Anything that goes wrong merges, with a line.
 */
import { spawnSync } from 'node:child_process';
import { clashTypes, clashesOf, filesToRead, parseRustDiff, sideOf, type Clash, type SideDiff } from '../server/clashCheck.ts';
import { repoCi } from '../server/repoCi.ts';
import { rpcCall } from './daemonRpc.ts';
import { isMainModule } from './isMain.ts';
import type { PrDeps, WorkflowRun } from './prFlow.ts';

export const CLASH_OP = 'pr/clash';

export interface ClashAnswer {
  on?: boolean;
  why?: string;
}
/** Asks the portal (`op` ask) or tells it (flag, open), through this machine's daemon. Throws when it cannot. */
export type ClashPortal = (body: Record<string, unknown>) => ClashAnswer;

export interface ClashPr {
  repo: string;
  number: number;
  head: string;
  headRef?: string;
  base: string;
}

/** When the head's green gate was created: of each workflow's newest green run, the earliest. */
export function greenSince(runs: readonly WorkflowRun[]): string | undefined {
  const newest = new Map<string, string>();
  for (const r of runs) {
    const wf = r.workflowName ?? r.name ?? '';
    if (r.conclusion === 'success' && r.createdAt && r.createdAt > (newest.get(wf) ?? '')) newest.set(wf, r.createdAt);
  }
  return [...newest.values()].sort()[0];
}

const DIFF = ['diff', '-U0', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];

/** The clashes of `pr` with its base branch since `since`, from local git. Throws when git cannot answer. */
export function localClashes(d: Pick<PrDeps, 'run'>, pr: ClashPr, since: string): Clash[] {
  const git = (...args: string[]) => {
    const r = d.run('git', args);
    if (r.code !== 0) throw new Error(`git ${args[0]}: ${(r.err || r.out).trim().slice(0, 200) || `exit ${r.code}`}`);
    return r.out;
  };
  const trunk = `refs/remotes/origin/${pr.base}`;
  git('fetch', '-q', 'origin', `+refs/heads/${pr.base}:${trunk}`, `refs/pull/${pr.number}/head`);
  const tip = git('rev-parse', trunk).trim();
  const base = git('rev-list', '--first-parent', `--before=${since}`, '-1', trunk).trim();
  if (!base) throw new Error(`no commit of ${pr.base} before ${since}`);
  if (base === tip) return [];
  const forkPoint = git('merge-base', tip, pr.head).trim();
  const side = (from: string, to: string): SideDiff => {
    const files = parseRustDiff(git(...DIFF, from, to, '--', 'crates'));
    const texts = new Map(filesToRead(files).map((f) => [`${f.side}:${f.path}`, git('show', `${f.side === 'new' ? to : from}:${f.path}`)]));
    return sideOf(files, (s, p) => texts.get(`${s}:${p}`) ?? '');
  };
  return clashesOf(side(forkPoint, pr.head), side(base, tip), pr.base);
}

/** Whether `ff-pr merge` holds this pull request for one more gate run; it has then said why. */
export function clashHolds(d: PrDeps, pr: ClashPr, runs: readonly WorkflowRun[]): boolean {
  const ref = `${pr.repo}#${pr.number}`;
  if (!d.clashPortal || !repoCi(pr.repo)?.freshBeforeMerge) return false;
  const tell = (op: string, more: Record<string, unknown> = {}) => d.clashPortal!({ op, repo: pr.repo, pr: pr.number, ...more });
  const open = (why: string) => {
    d.write(`ff-pr: clash check: not checked (${why}); merging\n`);
    return false;
  };
  try {
    const a = tell('ask', { headRef: pr.headRef });
    if (!a.on) return open(a.why ?? 'the portal says it is off');
  } catch (e) {
    return open((e as Error).message);
  }
  try {
    const since = greenSince(runs);
    if (!since) throw new Error('no creation time of its green gate run');
    const key = `ff-pr.clash${pr.number}`;
    const flagged = d.run('git', ['config', '--local', '--get', key]).out.trim();
    if (flagged && flagged !== pr.head) {
      d.write(`ff-pr: clash check: its one extra gate run is used (flagged at ${flagged.slice(0, 10)}); merging\n`);
      return false;
    }
    const clashes = localClashes(d, pr, since);
    if (!clashes.length) return false;
    const kept = d.run('git', ['config', '--local', key, pr.head]);
    if (kept.code !== 0) throw new Error(`cannot note the flag in git config: ${(kept.err || kept.out).trim().slice(0, 200)}`);
    if (!flagged) {
      try {
        tell('flag', { head: pr.head, types: clashTypes(clashes), detail: clashes.map((c) => c.text).join('; ') });
      } catch (e) {
        d.write(`ff-pr: clash check: the portal did not log this flag (${(e as Error).message})\n`);
      }
    }
    d.write(
      `ff-pr: not merged: ${ref} may not compile with what landed on ${pr.base} since its green gate (w11479, a text check that can be wrong):\n` +
        clashes.map((c) => `  - ${c.type}: ${c.text}\n`).join('') +
        `Run \`ff-pr push --merge-base\`, fix what no longer compiles, and block on CI again. It is held once: the new head merges on green.\n`,
    );
    return true;
  } catch (e) {
    const why = (e as Error).message;
    try {
      tell('open', { why });
    } catch {
      /* the line below still says it */
    }
    return open(why);
  }
}

/** The portal through this machine's daemon, for ff-pr's synchronous CLI: this module run as a child makes the call. */
export const daemonClashPortal =
  (env: NodeJS.ProcessEnv = process.env, spawn = spawnSync): ClashPortal =>
  (body) => {
    const nodeArgs = process.execArgv.filter((a) => /strip-types|transform-types/.test(a));
    const r = spawn(process.execPath, [...nodeArgs, import.meta.filename, '--rpc-clash'], { encoding: 'utf8', windowsHide: true, timeout: 20_000, env, input: JSON.stringify(body) });
    if (r.status !== 0) throw new Error((r.stderr || r.error?.message || `exit ${r.status}`).replace(/\s+/g, ' ').trim().slice(0, 300));
    return JSON.parse(r.stdout) as ClashAnswer;
  };

if (isMainModule(import.meta.filename) && process.argv.includes('--rpc-clash')) {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  try {
    process.stdout.write(JSON.stringify(await rpcCall<ClashAnswer>(CLASH_OP, JSON.parse(text) as Record<string, unknown>, process.env, 12_000)));
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}
