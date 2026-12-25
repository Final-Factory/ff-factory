// The revert of a batch culprit, as a pull request FF Factory opens and merges on green (w7754; docs/intake.md, "Reverting a
// batch culprit"). lothsahn, asked how a merge that broke the trunk's batch is reverted in the game repo and ffu: "Do what you
// think is best. Be consistent for FF1 and FFU"; the pick was FF Factory opening the revert as a pull request and merging it
// once its quick checks pass, in both repos. Before it the game repo's master batch (masterBatch.ts) filed an urgent request
// whose worker opened that revert PR (a median 20 minutes from red to revert merged, 48 at worst, measured over ten culprits),
// and ffu's culprit job pushed the revert straight to main, unchecked (its revert of #994 left main not compiling, and #1022
// went red after it).
//
// open() asks GitHub for the revert of a merged pull request (the GraphQL revertPullRequest mutation, what the "Revert" button
// does: a branch `revert-<n>-<head>` and a pull request into the same base), at most once per (repo, pull request). Its own
// tick reads each open revert's checks at the revert's head (blockerWatch.ts ghChecks, as a worker's CI wait reads them) and:
// - green: merges it at exactly that head (`gh pr merge --merge --match-head-commit`), with no Evidence check: a revert only
//   puts back the trunk as it was before the culprit, and the batch's bisect is its evidence (pr_evidence.py would ask a
//   revert of a visual change for a built-player still it cannot have);
// - red, closed, not mergeable, or a merge GitHub refuses for good: the ops people hear once, and so does each culprit request
//   attach() named (Orchestrators.revertFailed: a worker blocked on the revert resumes), whose worker then reverts by hand as
//   its brief says. A refusal that passes (a required check not reported yet, the base just moved, GitHub's 5xx) is tried
//   again on the next ticks, up to MERGE_TRIES. Still pending after PENDING_MS: only the ops people hear, once (it may still
//   merge, so nobody reverts beside it). Nothing is merged on anything but green.
// A merged or closed revert, or one merged by a person, drops out. The culprit's request still lands the fix again.
// w9204 (ben: "stop 'person must look' alarms when it bisects a tip from before a revert already merged"): a second culprit
// verdict on a PR whose revert was opened here is read against that revert. The culprit job bisects the tip of the red run it
// was started for, which can be older than the revert (twice on 2026-12-14: ffu culprit run 49267016920 bisected 909e321eda,
// from before revert #2291 of #2274 merged; run 49316025676 bisected 423c442d8d, from before revert #2302 of #2296 merged).
// When the revert merged and its merge commit is not in the verdict's tip, the verdict is stale: handled, nobody told. A revert
// that merged and is in the tip (the PR landed again and broke main again), or one that never merged, is still a person's.
import fs from 'node:fs';
import path from 'node:path';
import { checkObject, readJsonDurable } from './durable.ts';
import { fileWrites } from './writeLane.ts';
import { dryRun } from './dryRun.ts';
import { ghRunner, type Runner } from './githubTokens.ts';
import { ghChecks, type CiState } from './blockerWatch.ts';
import { repoCi } from './repoCi.ts';

const EVERY_MS = 2 * 60_000;
/** A revert still waiting on its checks this long is told to the ops people (once). The game repo's PR gate: 3 to 30 minutes. */
export const PENDING_MS = 3 * 60 * 60_000;
const KEEP_OPENED = 400;
/** A merge refusal that passes is tried again on this many ticks in all (2 minutes apart) before a person hears. */
export const MERGE_TRIES = 5;
/**
 * What GitHub says when a merge fails for now, not for good (gh's own words; reviews of w7754 by w7779, w7781). "the base
 * branch policy prohibits the merge" is gh's line for a blocked merge state: mostly a required check not reported yet, but
 * also a review a person must give, which MERGE_TRIES ends.
 */
const PASSING = /required status checks? .*(expected|pending|in progress)|base branch policy prohibits the merge|base branch was modified|HTTP 5\d\d|timed? ?out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|something went wrong|try again|secondary rate limit|abuse detection/i;
export const passingRefusal = (said: string) => PASSING.test(said);

export interface RevertGh {
  /** GitHub's revert of a merged pull request: the new pull request's number and link. Throws with what GitHub said. */
  open(repo: string, pr: number, title: string | undefined, body: string): Promise<{ number: number; url: string }>;
  /** The pull request's state (OPEN, MERGED, CLOSED), head commit and mergeability. */
  view(repo: string, pr: number): Promise<{ state: string; head: string; mergeable?: string; mergeCommit?: string }>;
  /** w9204: whether commit `base` is in `head`'s history (GitHub's compare: ahead or identical). Throws with what GitHub said. */
  contains(repo: string, base: string, head: string): Promise<boolean>;
  /** Its checks at `head` (blockerWatch.ts ghChecks). */
  checks(ref: string, head: string): Promise<CiState>;
  /** `gh pr merge --merge --match-head-commit head`. Throws with what GitHub said. */
  merge(repo: string, pr: number, head: string): Promise<void>;
}

export interface PendingRevert {
  repo: string;
  /** The culprit's pull request. */
  culprit: number;
  /** The revert's pull request. */
  revert: number;
  url: string;
  opened: string;
  /** What named the culprit, for the ops line ("the master batch run 123"). */
  by: string;
  /** Set once the ops people heard it is still pending. */
  late?: true;
  /** The culprit's requests (attach()): told too when the revert cannot merge, so a worker reverts by hand. */
  tell?: string[];
  /** Merge refusals that pass, tried again (MERGE_TRIES). */
  refused?: number;
}

interface Persisted {
  v: 1;
  pending: PendingRevert[];
  /** "<repo>#<culprit pr>" whose revert was opened (or asked for and refused), newest last: never opened twice. */
  opened: string[];
  /** w9204: "<repo>#<culprit pr>" to its revert's pull request number, so a later verdict can be read against that revert. */
  reverts?: Record<string, number>;
}

/**
 * What open() did. `stale` (w9204): the revert already merged and the verdict's tip is from before it, so the verdict was
 * handled already. `later`: GitHub could not be read to settle that; ask again at the next look.
 */
export type RevertOpened =
  | { ok: true; number: number; url: string; repeat: boolean; stale?: { merge: string } }
  | { ok: false; why: string; later?: true };

export interface BatchRevertsDeps {
  dataDir: string;
  /** Whose GitHub token opens and merges (the system payer's, as the batch watches read with). */
  person: () => string | undefined;
  /** The ops people hear a line (masterBatch.ts / ffuPostMerge.ts toOps). */
  toOps: (text: string) => void;
  /** A revert merged on green. */
  merged?: (p: PendingRevert, head: string) => void;
  /** A culprit request attach() named hears that the revert cannot merge (Orchestrators.revertFailed). */
  toRequest?: (id: string, a: { mark: string; line: string; text: string }) => unknown;
  /** w10234: when a revert cannot merge (e.g. conflicts) and no open culprit request takes it, file a frantic fix. */
  fileFranticFix?: (p: PendingRevert, what: string) => string | undefined;
  gh?: RevertGh;
  now?: () => number;
}

const key = (repo: string, pr: number) => `${repo.toLowerCase()}#${pr}`;
const said = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0].slice(0, 300);

export class BatchReverts {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private data: Persisted;
  private readonly file: string;
  private readonly d: BatchRevertsDeps;
  private readonly gh: RevertGh;

  constructor(d: BatchRevertsDeps) {
    this.d = d;
    this.file = path.join(d.dataDir, 'batch-reverts.json');
    this.gh = d.gh ?? ghReverts((what) => ghRunner(d.person(), what));
    let raw: Partial<Persisted> | undefined;
    try {
      raw = readJsonDurable<Partial<Persisted>>(this.file, { check: checkObject });
    } catch {
      raw = undefined;
    }
    const ok = (p: unknown): p is PendingRevert => !!p && typeof p === 'object' && typeof (p as PendingRevert).repo === 'string' && Number.isInteger((p as PendingRevert).revert);
    this.data = {
      v: 1,
      pending: Array.isArray(raw?.pending) ? raw.pending.filter(ok) : [],
      opened: Array.isArray(raw?.opened) ? raw.opened.filter((x): x is string => typeof x === 'string') : [],
      reverts: Object.fromEntries(Object.entries(raw?.reverts && typeof raw.reverts === 'object' ? raw.reverts : {}).filter((e): e is [string, number] => Number.isInteger(e[1]))),
    };
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  start() {
    if (dryRun()) return this;
    this.timer = setInterval(() => void this.tick(), EVERY_MS);
    this.timer.unref?.();
    return this;
  }

  close() {
    clearInterval(this.timer);
  }

  pending(): readonly PendingRevert[] {
    return this.data.pending;
  }

  private save(): Promise<void> {
    this.data.opened = this.data.opened.slice(-KEEP_OPENED);
    const keep = new Set(this.data.opened);
    this.data.reverts = Object.fromEntries(Object.entries(this.data.reverts ?? {}).filter(([k]) => keep.has(k)));
    return fileWrites.writeJson(this.file, this.data, { ensureDir: true }).catch((e: Error) => {
      console.warn(`batch reverts: could not save ${this.file}: ${said(e)}`);
    });
  }

  /**
   * Opens the revert of merged pull request `pr` in `repo`, once: a second ask for the same one answers the first's (repeat),
   * or why it was not opened. `tip` (w9204): the commit the verdict bisected; a second ask whose tip is from before the first
   * revert merged answers that revert as stale. Never throws.
   */
  async open(a: { repo: string; pr: number; title?: string; body: string; by: string; tip?: string }): Promise<RevertOpened> {
    const k = key(a.repo, a.pr);
    const had = this.data.pending.find((p) => key(p.repo, p.culprit) === k);
    if (had) return { ok: true, number: had.revert, url: had.url, repeat: true };
    if (this.data.opened.includes(k)) return this.again(a.repo, a.pr, this.data.reverts?.[k], a.tip);
    if (dryRun()) return { ok: false, why: 'a dry run opens nothing' };
    this.data.opened.push(k);
    // Wait until the once-only guard is on disk before opening a revert PR on GitHub (w11383).
    await this.save();
    try {
      const r = await this.gh.open(a.repo, a.pr, a.title, a.body);
      this.data.pending.push({ repo: a.repo, culprit: a.pr, revert: r.number, url: r.url, opened: new Date(this.now()).toISOString(), by: a.by });
      (this.data.reverts ??= {})[k] = r.number;
      await this.save();
      console.log(`batch reverts: opened ${a.repo}#${r.number}, the revert of PR #${a.pr} (${a.by})`);
      return { ok: true, number: r.number, url: r.url, repeat: false };
    } catch (e) {
      console.warn(`batch reverts: could not open the revert of ${a.repo}#${a.pr}: ${said(e)}`);
      return { ok: false, why: `GitHub did not open the revert: ${said(e)}` };
    }
  }

  /**
   * w9204: a second culprit verdict on a PR whose revert FF Factory opened (or tried to) once, its own revert no longer open.
   * Stale when that revert merged and its merge commit is not in the verdict's tip: the bisect ran on main from before the
   * revert. Anything else (no revert recorded, it never merged, or it merged and is in the tip, so the PR broke main again
   * after landing again) is a person's to read.
   */
  private async again(repo: string, pr: number, revert: number | undefined, tip: string | undefined): Promise<RevertOpened> {
    const person = `FF Factory already opened (or tried to open) a revert of PR #${pr} once; a second culprit verdict on it is a person's to read`;
    if (!revert || !tip) return { ok: false, why: person };
    let v: { state: string; mergeCommit?: string };
    try {
      v = await this.gh.view(repo, revert);
    } catch (e) {
      console.warn(`batch reverts: could not read ${repo}#${revert}, the revert of PR #${pr}: ${said(e)}`);
      return { ok: false, why: `could not read its revert PR #${revert}: ${said(e)}`, later: true };
    }
    if (v.state !== 'MERGED' || !v.mergeCommit) return { ok: false, why: `${person}: its revert, PR #${revert}, is ${(v.state || 'unknown').toLowerCase()}, not merged, so main may still hold PR #${pr}` };
    let inTip: boolean;
    try {
      inTip = await this.gh.contains(repo, v.mergeCommit, tip);
    } catch (e) {
      console.warn(`batch reverts: could not compare ${v.mergeCommit.slice(0, 10)} with ${tip.slice(0, 10)} in ${repo}: ${said(e)}`);
      return { ok: false, why: `could not compare its revert's merge ${v.mergeCommit.slice(0, 10)} with the bisected tip ${tip.slice(0, 10)}: ${said(e)}`, later: true };
    }
    if (inTip) return { ok: false, why: `${person}: its revert, PR #${revert} (${v.mergeCommit.slice(0, 10)}), is in the bisected tip ${tip.slice(0, 10)}, so PR #${pr} landed again and broke main again` };
    return { ok: true, number: revert, url: `https://github.com/${repo}/pull/${revert}`, repeat: true, stale: { merge: v.mergeCommit } };
  }

  /**
   * The culprit's requests for the open revert of `repo`#`pr` (the master batch's re-land request, ffu's reverted PR's
   * request): if FF Factory cannot merge the revert, they hear it and revert by hand. A revert not open here: nothing.
   */
  attach(repo: string, pr: number, ids: readonly string[]) {
    const p = this.data.pending.find((x) => key(x.repo, x.culprit) === key(repo, pr));
    if (!p || !ids.length) return;
    p.tell = [...new Set([...(p.tell ?? []), ...ids])];
    void this.save();
  }

  /** Reads each open revert once: merges it on green, drops it when merged or closed, tells the ops people when it cannot. */
  async tick(): Promise<string[]> {
    if (this.busy) return [];
    this.busy = true;
    const did: string[] = [];
    try {
      for (const p of [...this.data.pending]) {
        const line = await this.one(p);
        if (line) did.push(line);
      }
    } finally {
      this.busy = false;
      await this.save();
    }
    return did;
  }

  private drop(p: PendingRevert) {
    this.data.pending = this.data.pending.filter((x) => x !== p);
  }

  /** The ops people hear it; `final` (it is dropped, FF Factory will not merge it): the culprit's requests too. */
  private ops(p: PendingRevert, what: string, final = true) {
    const tell = final && this.d.toRequest ? (p.tell ?? []) : [];
    const told: string[] = [];
    const not: string[] = [];
    for (const id of tell) {
      const mark = `batch revert PR #${p.revert} of PR #${p.culprit} not merged`;
      try {
        const r = this.d.toRequest!(id, {
          mark,
          line: `${mark}: it ${what.replace(/\.$/, '')}; revert PR #${p.culprit} by hand`,
          text: `FF Factory's revert of PR #${p.culprit}, PR #${p.revert} (${p.url}), ${what} FF Factory will not merge it, so revert PR #${p.culprit} by hand now: fix PR #${p.revert} so its checks pass, or close it and open your own revert of PR #${p.culprit} (a branch from the base, \`git revert -m 1 <PR #${p.culprit}'s merge commit>\`), and merge it on green. Then land the fix again as your brief says.`,
        });
        // Orchestrators.revertFailed: false when the request is gone or closed another way (cancelled, rejected).
        (r === false ? not : told).push(r === false || r === undefined || r === true ? id : `${id} (${String(r)})`);
      } catch (e) {
        not.push(id);
        console.warn(`batch reverts: could not tell ${id} about ${p.repo}#${p.revert}: ${said(e)}`);
      }
    }
    const filedFix = final && told.length === 0 ? this.d.fileFranticFix?.(p, what) : undefined;
    const who = !final
      ? 'The culprit\'s request is not told yet: it may still merge.'
      : [
          told.length ? `${told.join(', ')} ${told.length > 1 ? 'were' : 'was'} told to revert it by hand.` : '',
          not.length ? `${not.join(', ')} could not be told (closed another way, or gone).` : '',
          filedFix ? `Filed frantic fix ${filedFix} to revert it.` : told.length ? '' : 'No culprit request takes it, so a person reverts it.',
        ]
          .filter(Boolean)
          .join(' ');
    this.d.toOps(`[batch revert] A person must look: ${p.repo}#${p.revert} (${p.url}), FF Factory's revert of PR #${p.culprit}, which ${p.by} named as the culprit, ${what} ${who}`);
  }

  /** A read of the revert that keeps failing still reaches the ops people once it is PENDING_MS old (w7779's review). */
  private readFailed(p: PendingRevert, ref: string, what: string, e: unknown): string | undefined {
    console.warn(`batch reverts: could not read ${what}${ref}: ${said(e)}`);
    if (p.late || this.now() - Date.parse(p.opened) <= PENDING_MS) return undefined;
    p.late = true;
    this.ops(p, `could not be read for over ${PENDING_MS / 3_600_000} hours (${said(e)}).`, false);
    return `${ref}: unreadable, ops told`;
  }

  private async one(p: PendingRevert): Promise<string | undefined> {
    const ref = `${p.repo}#${p.revert}`;
    let v: { state: string; head: string; mergeable?: string };
    try {
      v = await this.gh.view(p.repo, p.revert);
    } catch (e) {
      return this.readFailed(p, ref, '', e);
    }
    if (v.state === 'MERGED') {
      this.drop(p);
      return `${ref}: merged (not by FF Factory)`;
    }
    if (v.state === 'CLOSED') {
      this.drop(p);
      this.ops(p, 'was closed without merging.');
      return `${ref}: closed, ops told`;
    }
    if (v.mergeable === 'CONFLICTING') {
      this.drop(p);
      this.ops(p, `conflicts with its base now, so it cannot merge.`);
      return `${ref}: conflicts, ops told`;
    }
    let ci: CiState;
    try {
      ci = await this.gh.checks(ref, v.head);
    } catch (e) {
      return this.readFailed(p, ref, 'the checks of ', e);
    }
    if (!ci.done) {
      if (!p.late && this.now() - Date.parse(p.opened) > PENDING_MS) {
        p.late = true;
        this.ops(p, `has waited on its checks for over ${PENDING_MS / 3_600_000} hours (${ci.text}).`, false);
        return `${ref}: checks still pending, ops told`;
      }
      return undefined;
    }
    if (!ci.green) {
      this.drop(p);
      this.ops(p, `went red, so it was not merged: ${ci.failed || ci.text}.`);
      return `${ref}: red, ops told`;
    }
    try {
      await this.gh.merge(p.repo, p.revert, v.head);
    } catch (e) {
      const why = said(e);
      p.refused = (p.refused ?? 0) + 1;
      if (passingRefusal(why) && p.refused < MERGE_TRIES) {
        console.warn(`batch reverts: GitHub refused to merge ${ref} for now (${p.refused} of ${MERGE_TRIES}), tried again next tick: ${why}`);
        return `${ref}: merge refused for now (${why}), tried again`;
      }
      this.drop(p);
      this.ops(p, `was green but GitHub refused the merge${p.refused > 1 ? ` ${p.refused} times` : ''}: ${why}.`);
      return `${ref}: merge refused, ops told`;
    }
    this.drop(p);
    // w11156: worded as BlockerWatch's line, so one search of the journal finds the reason of every portal merge.
    const fresh = repoCi(p.repo)?.freshBeforeMerge ? ' without a further freshness recheck: an automatic revert is never rechecked; rechecks used 0 (none apply)' : '';
    console.log(`batch reverts: merged ${ref} at ${v.head.slice(0, 10)}, the revert of PR #${p.culprit}${fresh}`);
    try {
      this.d.merged?.(p, v.head);
    } catch (e) {
      console.warn(`batch reverts: after merging ${ref}: ${said(e)}`);
    }
    return `${ref}: merged on green`;
  }
}

const REPO = /^([\w.-]+)\/([\w.-]+)$/;

/** The GitHub side, through gh on one person's token. */
export function ghReverts(runner: (what: string) => Runner): RevertGh {
  const opts = { timeoutMs: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: '1' } };
  const fail = (what: string, r: { stdout: string; stderr: string }) => new Error(`${what}: ${(r.stderr || r.stdout).trim().split('\n')[0].slice(0, 300)}`);
  return {
    async open(repo, pr, title, body) {
      const m = REPO.exec(repo);
      if (!m) throw new Error(`"${repo}" is not owner/name`);
      const run = runner(`the revert of ${repo}#${pr}`);
      const q = await run('gh', ['api', 'graphql', '-f', 'query=query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){id state}}}', '-f', `o=${m[1]}`, '-f', `n=${m[2]}`, '-F', `p=${pr}`], opts);
      if (q.code !== 0) throw fail(`reading ${repo}#${pr}`, q);
      const node = (JSON.parse(q.stdout) as { data?: { repository?: { pullRequest?: { id?: string; state?: string } } } }).data?.repository?.pullRequest;
      if (!node?.id) throw new Error(`${repo}#${pr} was not found`);
      if (node.state !== 'MERGED') throw new Error(`${repo}#${pr} is ${node.state ?? 'not merged'}, so there is no merge to revert`);
      const args = ['api', 'graphql', '-f', 'query=mutation($id:ID!,$b:String!,$t:String){revertPullRequest(input:{pullRequestId:$id,body:$b,title:$t}){revertPullRequest{number url}}}', '-f', `id=${node.id}`, '-f', `b=${body}`];
      if (title) args.push('-f', `t=${title}`);
      const r = await run('gh', args, opts);
      if (r.code !== 0) throw fail(`revertPullRequest ${repo}#${pr}`, r);
      const out = (JSON.parse(r.stdout) as { data?: { revertPullRequest?: { revertPullRequest?: { number?: number; url?: string } } }; errors?: { message?: string }[] });
      const n = out.data?.revertPullRequest?.revertPullRequest;
      if (!n?.number) throw new Error(out.errors?.[0]?.message ?? 'GitHub answered no pull request');
      return { number: n.number, url: n.url ?? `https://github.com/${repo}/pull/${n.number}` };
    },
    async view(repo, pr) {
      const r = await runner(`reading ${repo}#${pr}`)('gh', ['pr', 'view', String(pr), '-R', repo, '--json', 'state,headRefOid,mergeable,mergeCommit'], opts);
      if (r.code !== 0) throw fail(`gh pr view ${repo}#${pr}`, r);
      const j = JSON.parse(r.stdout) as { state?: string; headRefOid?: string; mergeable?: string; mergeCommit?: { oid?: string } | null };
      return { state: j.state ?? '', head: j.headRefOid ?? '', mergeable: j.mergeable, ...(j.mergeCommit?.oid ? { mergeCommit: j.mergeCommit.oid } : {}) };
    },
    async contains(repo, base, head) {
      if (!REPO.test(repo) || !/^[0-9a-f]{40}$/.test(base) || !/^[0-9a-f]{40}$/.test(head)) throw new Error(`not a repo and two full shas: ${repo} ${base} ${head}`);
      const r = await runner(`comparing ${repo} ${base.slice(0, 10)}...${head.slice(0, 10)}`)('gh', ['api', `repos/${repo}/compare/${base}...${head}?per_page=1`, '--jq', '.status'], opts);
      if (r.code !== 0) throw fail(`compare ${base.slice(0, 10)}...${head.slice(0, 10)}`, r);
      const status = r.stdout.trim();
      if (!['ahead', 'identical', 'behind', 'diverged'].includes(status)) throw new Error(`compare answered "${status}"`);
      return status === 'ahead' || status === 'identical';
    },
    checks(ref, head) {
      return ghChecks(ref, runner(`the checks of ${ref}`), undefined, { refused: new Map(), head });
    },
    async merge(repo, pr, head) {
      const r = await runner(`the merge of ${repo}#${pr}`)('gh', ['pr', 'merge', String(pr), '-R', repo, '--merge', '--match-head-commit', head], opts);
      if (r.code !== 0) throw fail(`gh pr merge ${repo}#${pr}`, r);
    },
  };
}
