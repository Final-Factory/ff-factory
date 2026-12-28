/**
 * What `ff-pr merge` asks after CI is green and before `gh pr merge`, of the pull request's diff and the trunk's since its
 * green gate run was created, from the checkout's own git (no GitHub API call): does the new code of one side use a type the
 * other changed (w11479, server/clashCheck.ts), and did the trunk move on in the same source files (w11697,
 * server/staleFiles.ts)?
 * A yes: not merged once; the worker merges the trunk in and waits for one more gate run. The clone's git config remembers
 * the head each check held (`ff-pr.clash<n>`, `ff-pr.stale<n>`), so the head after it passes that check whatever it says. The
 * portal holds the switches (live config ciClashCheck, ciStaleFilesCheck) and the log, through the daemon (`pr/clash`).
 * Anything that goes wrong merges, with a line.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clashTypes, clashesOf, filesToRead, parseRustDiff, sideOf, type Clash, type SideDiff } from '../server/clashCheck.ts';
import { repoCi } from '../server/repoCi.ts';
import { STALE_MIN_MERGES, staleFilesOf, type StaleFiles } from '../server/staleFiles.ts';
import { CLASH_OP, rpcCall } from './daemonRpc.ts';
import { isMainModule } from './isMain.ts';
import type { PrDeps, WorkflowRun } from './prFlow.ts';

export interface ClashAnswer {
  on?: boolean;
  why?: string;
  /** w11697: the stale files check's own answer. Absent: a portal from before it. */
  stale?: { on?: boolean; why?: string };
}
/** Asks the portal (`op` ask) or tells it (flag, open, stale, stale-open), through this machine's daemon. Throws when it cannot. */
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

/** Where the trunk stood at the green gate (`base`) and stands now (`tip`), and where the pull request left it. */
export interface TrunkMove {
  base: string;
  tip: string;
  forkPoint: string;
  /** The bare repository to read them from, where the clone's own history is too short (historyCopy). Absent: the clone. */
  dir?: string;
}

const gitOf =
  (d: Pick<PrDeps, 'run'>, dir?: string) =>
  (...args: string[]): string => {
    const r = d.run('git', dir ? ['-C', dir, ...args] : args);
    if (r.code !== 0) throw new Error(`git ${args[0]}: ${(r.err || r.out).trim().slice(0, 200) || `exit ${r.code}`}`);
    return r.out;
  };

/** `tip` and where the trunk stood at `since`; undefined: it has not moved. Throws when this history does not reach back that far. */
function moveIn(git: ReturnType<typeof gitOf>, pr: ClashPr, trunk: string, since: string): TrunkMove | undefined {
  const tip = git('rev-parse', trunk).trim();
  const base = git('rev-list', '--first-parent', `--before=${since}`, '-1', trunk).trim();
  if (!base) throw new Error(`no commit of ${pr.base} before ${since}`);
  if (base === tip) return undefined;
  return { base, tip, forkPoint: git('merge-base', tip, pr.head).trim() };
}

/**
 * The trunk's whole history and the pull request's head in a new bare repository at `dir`, without file contents: git
 * fetches those of the files a diff names when it reads them. Measured on ffu: 11 to 18 s and 30 MB with both checks' diffs, where
 * deepening a shallow clone by 100 commits took 100 s and 435 MB, which stay in the worker's clone.
 */
function historyCopy(d: Pick<PrDeps, 'run'>, pr: ClashPr, dir: string): void {
  const url = gitOf(d)('remote', 'get-url', 'origin').trim();
  gitOf(d)('clone', '-q', '--bare', '--filter=blob:none', '--single-branch', '--no-tags', '-b', pr.base, url, dir);
  gitOf(d, dir)('fetch', '-q', 'origin', `refs/pull/${pr.number}/head`);
}

/**
 * What the trunk did since `since`, from local git after one fetch; undefined: it has not moved. A shallow clone
 * (`--depth`) can lack the trunk's commit at the green gate or the one the pull request left it at: both are then read from
 * a history copy at `copyDir()`. Throws when git cannot answer.
 */
export function trunkMove(d: Pick<PrDeps, 'run'>, pr: ClashPr, since: string, copyDir: () => string): TrunkMove | undefined {
  const git = gitOf(d);
  const trunk = `refs/remotes/origin/${pr.base}`;
  git('fetch', '-q', 'origin', `+refs/heads/${pr.base}:${trunk}`, `refs/pull/${pr.number}/head`);
  try {
    return moveIn(git, pr, trunk, since);
  } catch (e) {
    if (git('rev-parse', '--is-shallow-repository').trim() !== 'true') throw e;
    const dir = copyDir();
    try {
      historyCopy(d, pr, dir);
      const m = moveIn(gitOf(d, dir), pr, `refs/heads/${pr.base}`, since);
      return m && { ...m, dir };
    } catch (e2) {
      throw new Error(`shallow clone (${(e as Error).message}), and its history copy failed: ${(e2 as Error).message}`);
    }
  }
}

/** The clashes of `pr` with its base branch (w11479), from local git. */
export function localClashes(d: Pick<PrDeps, 'run'>, pr: ClashPr, m: TrunkMove): Clash[] {
  const git = gitOf(d, m.dir);
  const side = (from: string, to: string): SideDiff => {
    const files = parseRustDiff(git(...DIFF, from, to, '--', 'crates'));
    const texts = new Map(filesToRead(files).map((f) => [`${f.side}:${f.path}`, git('show', `${f.side === 'new' ? to : from}:${f.path}`)]));
    return sideOf(files, (s, p) => texts.get(`${s}:${p}`) ?? '');
  };
  return clashesOf(side(m.forkPoint, pr.head), side(m.base, m.tip), pr.base);
}

/** Whether the base branch moved on in the pull request's own source files (w11697), from local git. */
export function localStale(d: Pick<PrDeps, 'run'>, head: string, m: TrunkMove): StaleFiles | undefined {
  const git = gitOf(d, m.dir);
  const merges = Number(git('rev-list', '--first-parent', '--merges', '--count', `${m.base}..${m.tip}`).trim());
  if (merges < STALE_MIN_MERGES) return undefined;
  const changed = (from: string, to: string) =>
    new Map(
      git('diff', '--numstat', '--no-renames', '--no-ext-diff', '-z', from, to, '--', 'crates')
        .split('\0')
        .filter(Boolean)
        .map((l) => l.split('\t'))
        .map(([added, removed, file]) => [file, Number(added) + Number(removed)] as const),
    );
  return staleFilesOf(changed(m.forkPoint, head), changed(m.base, m.tip), merges);
}

/** One of the two checks: what it is called, how it looks, and what it says and logs when it holds. */
interface Check<T> {
  name: string;
  /** The clone's git config key that remembers the head it held. */
  key: string;
  openOp: string;
  find: (m: TrunkMove) => T | undefined;
  log: (found: T) => [op: string, body: Record<string, unknown>];
  say: (found: T) => string;
}

/** Whether `ff-pr merge` holds this pull request for one more gate run; it has then said why. */
export function heldBeforeMerge(d: PrDeps, pr: ClashPr, runs: readonly WorkflowRun[]): boolean {
  const ref = `${pr.repo}#${pr.number}`;
  if (!d.clashPortal || !repoCi(pr.repo)?.freshBeforeMerge) return false;
  const tell = (op: string, more: Record<string, unknown> = {}) => d.clashPortal!({ op, repo: pr.repo, pr: pr.number, ...more });
  const open = (name: string, why: string) => {
    d.write(`ff-pr: ${name}: not checked (${why}); merging\n`);
    return false;
  };
  let answer: ClashAnswer;
  try {
    answer = tell('ask', { headRef: pr.headRef });
  } catch (e) {
    return open('clash and stale files checks', (e as Error).message);
  }

  // One fetch for both checks: read at the first look, and a failure is each check's to log.
  let read: { m?: TrunkMove; failed?: Error } | undefined;
  let copy: string | undefined;
  const move = () => {
    if (!read) {
      try {
        const since = greenSince(runs);
        if (!since) throw new Error('no creation time of its green gate run');
        // sync-ok: runs in the worker's own `ff-pr merge` process, never on the daemon's loop
        read = { m: trunkMove(d, pr, since, () => (copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-pr-history-')), 'copy.git'))) };
      } catch (e) {
        read = { failed: e as Error };
      }
    }
    if (read.failed) throw read.failed;
    return read.m;
  };

  const holds = <T>(c: Check<T>, a: ClashAnswer | undefined): boolean => {
    if (!a?.on) return open(c.name, a?.why ?? 'the portal says it is off');
    try {
      const flagged = d.run('git', ['config', '--local', '--get', c.key]).out.trim();
      if (flagged && flagged !== pr.head) {
        d.write(`ff-pr: ${c.name}: its one extra gate run is used (flagged at ${flagged.slice(0, 10)}); not checked again\n`);
        return false;
      }
      const m = move();
      const found = m && c.find(m);
      if (!found) return false;
      const kept = d.run('git', ['config', '--local', c.key, pr.head]);
      if (kept.code !== 0) throw new Error(`cannot note the flag in git config: ${(kept.err || kept.out).trim().slice(0, 200)}`);
      if (!flagged) {
        const [op, body] = c.log(found);
        try {
          tell(op, { head: pr.head, ...body });
        } catch (e) {
          d.write(`ff-pr: ${c.name}: the portal did not log this hold (${(e as Error).message})\n`);
        }
      }
      d.write(`${c.say(found)}Run \`ff-pr push --merge-base\`, fix what no longer compiles, and block on CI again. It is held once for this: the new head merges on green.\n`);
      return true;
    } catch (e) {
      const why = (e as Error).message;
      try {
        tell(c.openOp, { why });
      } catch {
        /* the line below still says it */
      }
      return open(c.name, why);
    }
  };

  const clash: Check<Clash[]> = {
    name: 'clash check',
    key: `ff-pr.clash${pr.number}`,
    openOp: 'open',
    find: (m) => {
      const clashes = localClashes(d, pr, m);
      return clashes.length ? clashes : undefined;
    },
    log: (clashes) => ['flag', { types: clashTypes(clashes), detail: clashes.map((c) => c.text).join('; ') }],
    say: (clashes) =>
      `ff-pr: not merged: ${ref} may not compile with what landed on ${pr.base} since its green gate (w11479, a text check that can be wrong):\n` +
      clashes.map((c) => `  - ${c.type}: ${c.text}\n`).join(''),
  };
  const stale: Check<StaleFiles> = {
    name: 'stale files check',
    key: `ff-pr.stale${pr.number}`,
    openOp: 'stale-open',
    find: (m) => localStale(d, pr.head, m),
    log: (s) => ['stale', { merges: s.merges, files: s.files, lines: s.lines }],
    say: (s) =>
      `ff-pr: not merged: ${pr.base} took ${s.merges} merges since the green gate of ${ref} and changed ${s.files.length} of the same source files, ${s.lines} or more lines on each side (w11697):\n` +
      s.files.slice(0, 10).map((f) => `  - ${f}\n`).join('') +
      (s.files.length > 10 ? `  - and ${s.files.length - 10} more\n` : ''),
  };
  try {
    return holds(clash, answer) || holds(stale, answer.stale ?? { on: false, why: 'the portal does not know this check yet' });
  } finally {
    if (copy) {
      try {
        // sync-ok: runs in the worker's own `ff-pr merge` process, never on the daemon's loop
        fs.rmSync(path.dirname(copy), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        /* the temp folder's own clean-up takes it */
      }
    }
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
