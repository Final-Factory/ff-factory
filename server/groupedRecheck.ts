// w10758: grouped repeat check (K=2) for already-green PRs that need a pre-merge freshness recheck.
//
// Why (simulated in server/ciQueueSim.ts / w10758 c6: +9% merges/h, flat across 25..500 waiting PRs):
// - Already-green PRs pass repeat checks ~95% of the time, so pairing K=2 stale green PRs into one temporary
//   branch `ff-recheck/<prA>-<prB>-<nonce>` (`merge(merge(main, headA), headB)`) and running `ci.yml` once
//   cuts repeat-check runner time nearly in half without risking the 48% pair-failure penalty of grouping fresh PRs.
//
// Safety invariants:
// - Only PRs that ALREADY passed their own green PR gate and need a pre-merge freshness recheck enter the pool.
// - Each PR still merges ONLY on a green gate that covers it under today's freshness rules (post-batch check verifies
//   that no *other* overlapping src/ commit landed on main since the batch's baseMain; the partner PR's own merge
//   commit is excluded because the green batch explicitly tested `baseMain + A + B`).
// - If a pair fails (CI red, cancelled, timed out, or B conflicts with A), the temp branch is deleted and BOTH PRs
//   fall back to their own solo pre-merge freshness recheck (never re-pairing at the same head).
// - A single pending PR never stalls: it flushes to solo immediately if a runner is idle or after GROUP_RECHECK_WAIT_MS.
// - Owner-only live config `ciGroupedRecheck` ('off' | 'on'; unset = 'off') turns it off at once: any pending or
//   in-flight batch is cancelled/cleaned up and every PR immediately falls back to solo recheck.
import { checkObject, readJsonDurable, writeFileDurable } from './durable.ts';
import type { Runner } from './githubTokens.ts';
import { checkPostBatchFreshness } from './freshBeforeMerge.ts';
import { cancelRun, createBranch, deleteBranch, dispatch, listRuns, mergeIntoBranch, repoCi, trunkTip, type ActionsRun, type RepoCi } from './repoCi.ts';

/** Pair size for grouped repeat checks (K=2, simulated +9% merges/h in w10758 c6). */
export const GROUP_RECHECK_SIZE = 2;
/** Max time a single stale green PR waits for a partner while runners are busy before flushing to solo recheck. */
export const GROUP_RECHECK_WAIT_MS = 3 * 60_000;
/** Max time to wait for a dispatched grouped recheck workflow run to appear before failing open to solo. */
export const GROUP_RECHECK_NO_RUN_MS = 10 * 60_000;
/** Max wall time for a grouped recheck run before cancelling and falling back to solo. */
export const GROUP_RECHECK_TIMEOUT_MS = 90 * 60_000;
/** Prefix for temporary grouped-recheck branches on GitHub. */
export const GROUP_RECHECK_BRANCH_PREFIX = 'ff-recheck/';

export type CiGroupedRecheckMode = 'off' | 'on';

/** w10758: live config ciGroupedRecheck as read. Unset is 'off' until switched on; 'off' disables at once. */
export function ciGroupedRecheckMode(v: unknown): CiGroupedRecheckMode {
  return v === 'on' ? 'on' : 'off';
}

export interface GroupedRecheckMember {
  workId: string;
  repo: string;
  ref: string;
  pr: number;
  head: string;
  person?: string;
  files: readonly string[];
  enqueuedAt: number;
}

export interface GroupedRecheckBatch {
  id: string;
  repo: string;
  branch: string;
  baseMain: string;
  batchSha: string;
  members: GroupedRecheckMember[];
  createdAt: number;
  state: 'running' | 'passed';
  runId?: number;
  /** The run was asked for a second time: GitHub had started the first one on the branch before its second merge. */
  redispatched?: boolean;
  /** Merge commit SHAs of members in this batch that have already merged into trunk. */
  mergedPartnerShas: Set<string>;
  /** PR numbers of members that left this batch without merging: the run tested them, so the rest must not merge on it. */
  leftUnmerged: Set<number>;
}

export interface GroupedRecheckDeps {
  gh: (repo: string, person?: string) => Runner;
  mode?: () => unknown;
  /** Live config `ciPairMergeBlock`: 'off' lets a worker merge a held pull request by hand. */
  mergeBlock?: () => unknown;
  now?: () => number;
  log?: (line: string) => void;
  /** Where the pairs are kept across a portal restart; absent: in memory only (tests, a dry run). */
  file?: string;
  /** Whether the repo's CI runner pool currently has an idle runner (if so, never hold a lone pending PR). */
  hasIdleRunner?: (repo: string) => boolean;
  /** Whether `workId` is still blocked on CI for `ref` at `head` (if false, drop/cancel). */
  isStillWaiting?: (workId: string, ref: string, head: string) => boolean;
  /** Optional test overrides for GitHub operations. */
  ops?: {
    trunkTip?: (gh: Runner, c: RepoCi) => Promise<string>;
    createBranch?: (gh: Runner, c: RepoCi, branch: string, sha: string) => Promise<void>;
    mergeIntoBranch?: (gh: Runner, c: RepoCi, baseBranch: string, head: string, message: string) => Promise<{ ok: true; sha: string } | { ok: false; conflict: true }>;
    deleteBranch?: (gh: Runner, c: RepoCi, branch: string) => Promise<boolean>;
    dispatch?: (gh: Runner, c: RepoCi, workflow: string, ref: string) => Promise<void>;
    listRuns?: (gh: Runner, c: RepoCi, workflow: string, q: { event?: string; branch?: string; per_page?: number }) => Promise<ActionsRun[]>;
    cancelRun?: (gh: Runner, c: RepoCi, run: number) => Promise<boolean>;
    postBatchFreshness?: (
      gh: Runner,
      c: RepoCi,
      prFiles: readonly string[],
      baseMain: string,
      ignoreMergeShas: ReadonlySet<string>,
    ) => Promise<{ action: 'merge'; why?: string } | { action: 'stale'; crates: string[]; full: boolean; why: string }>;
  };
}

/** The state file's shape: the Sets of a batch as arrays. */
interface SavedState {
  pending: GroupedRecheckMember[];
  batches: (Omit<GroupedRecheckBatch, 'mergedPartnerShas' | 'leftUnmerged'> & { mergedPartnerShas: string[]; leftUnmerged: number[] })[];
  soloFallback: [string, number][];
  letGo?: [string, number][];
}

/** How long a pull request let go untested stays refused; a new head ends it at once. */
const LET_GO_MS = 6 * 3600_000;

const memberKey = (ref: string, head: string) => `${ref.toLowerCase()}@${head.toLowerCase()}`;

export class GroupedRecheck {
  private pending: GroupedRecheckMember[] = [];
  private batches = new Map<string, GroupedRecheckBatch>();
  /** PRs at `ref@head` that must run solo (pair failed, conflicted, timed out, or timed out waiting for partner). */
  private soloFallback = new Map<string, number>();
  /** PRs at `ref@head` dropped because their request stopped waiting: green on an old trunk, and nobody has tested them since. */
  private letGo = new Map<string, number>();
  private seq = 0;
  /** The state as last written. */
  private savedText = '';
  private d: GroupedRecheckDeps;

  constructor(d: GroupedRecheckDeps) {
    this.d = d;
    this.load();
  }

  /**
   * A restart (every deploy, about hourly) used to forget the running pairs: their runs went on with nobody reading
   * them, and the same pull requests were paired and run again (2 of the first 4 pairs, 2026-12-24 06:52Z).
   */
  private load(): void {
    if (!this.d.file) return;
    try {
      const saved = readJsonDurable<Partial<SavedState>>(this.d.file, { check: checkObject, generations: 0 });
      if (!saved) return;
      const batches = (saved.batches ?? []).map((b): [string, GroupedRecheckBatch] => [
        b.id,
        { ...b, mergedPartnerShas: new Set(b.mergedPartnerShas), leftUnmerged: new Set(b.leftUnmerged) },
      ]);
      const paired = new Set(batches.flatMap(([, b]) => b.members.map((m) => memberKey(m.ref, m.head))));
      const pending = (saved.pending ?? []).filter((m) => !paired.has(memberKey(m.ref, m.head)));
      const solo = new Map(saved.soloFallback ?? []);
      this.batches = new Map(batches);
      this.pending = pending;
      this.soloFallback = solo;
      this.letGo = new Map(saved.letGo ?? []);
      this.savedText = this.stateText();
      for (const b of this.batches.values()) this.log(`resumed ${b.branch} (${b.state}) after a restart`);
    } catch (e) {
      this.log(`could not read the saved pairs (${(e as Error).message}); starting with none`);
    }
  }

  private stateText(): string {
    const state: SavedState = {
      pending: this.pending,
      batches: [...this.batches.values()].map((b) => ({ ...b, mergedPartnerShas: [...b.mergedPartnerShas], leftUnmerged: [...b.leftUnmerged] })),
      soloFallback: [...this.soloFallback],
      letGo: [...this.letGo],
    };
    return JSON.stringify(state);
  }

  /** Write the state if it changed. A failed write costs only what a restart would forget, so it never stops a merge. */
  private save(): void {
    if (!this.d.file) return;
    const text = this.stateText();
    if (text === this.savedText) return;
    try {
      writeFileDurable(this.d.file, text, { generations: 0 });
      this.savedText = text;
    } catch (e) {
      this.log(`could not save the pairs (${(e as Error).message})`);
    }
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  private log(line: string) {
    (this.d.log ?? console.log)(`grouped recheck: ${line}`);
  }

  enabled(): boolean {
    return ciGroupedRecheckMode(this.d.mode?.()) === 'on';
  }

  /** Current grouped-recheck status for `ref` at `head`. */
  status(ref: string, head: string): 'none' | 'pending' | 'running' | 'ready' | 'solo' {
    const key = memberKey(ref, head);
    if (this.soloFallback.has(key)) return 'solo';
    if (this.pending.some((m) => memberKey(m.ref, m.head) === key)) return 'pending';
    for (const b of this.batches.values()) {
      if (b.members.some((m) => memberKey(m.ref, m.head) === key)) {
        return b.state === 'passed' ? 'ready' : 'running';
      }
    }
    return 'none';
  }

  /** Enqueue an already-green PR that needs a pre-merge freshness recheck. */
  enqueue(member: Omit<GroupedRecheckMember, 'enqueuedAt'>): boolean {
    if (!this.enabled()) return false;
    const st = this.status(member.ref, member.head);
    if (st !== 'none') return st === 'pending' || st === 'running';
    this.pending.push({ ...member, enqueuedAt: this.now() });
    this.log(`queued ${member.ref} (${member.workId}) at ${member.head.slice(0, 10)} for grouped recheck (${this.pending.length} pending)`);
    this.save();
    return true;
  }

  /**
   * Called when `status(ref, head) === 'ready'`. Checks post-batch freshness against current trunk,
   * excluding any partner PR from the same green batch that already merged.
   */
  async verifyReadyToMerge(
    ref: string,
    head: string,
  ): Promise<{ action: 'merge'; why?: string } | { action: 'solo'; why: string }> {
    const key = memberKey(ref, head);
    const batch = this.findBatch(key);
    if (!batch || batch.state !== 'passed') {
      this.markSolo(ref, head);
      return { action: 'solo', why: 'grouped recheck batch no longer present' };
    }
    const member = batch.members.find((m) => memberKey(m.ref, m.head) === key)!;
    if (batch.leftUnmerged.size) {
      const why = `its pair partner ${[...batch.leftUnmerged].map((n) => `#${n}`).join(', ')} did not merge, so the green run did not test ${ref} without it`;
      this.removeMemberFromBatch(batch, key, false);
      this.markSolo(ref, head);
      this.log(`${ref}: ${why}; falling back to solo check`);
      return { action: 'solo', why };
    }
    const c = repoCi(batch.repo);
    if (!c) return { action: 'merge' };
    const gh = this.d.gh(batch.repo, member.person);
    const check = this.d.ops?.postBatchFreshness ?? checkPostBatchFreshness;
    const res = await check(gh, c, member.files, batch.baseMain, batch.mergedPartnerShas);
    if (res.action === 'merge') return res;
    this.removeMemberFromBatch(batch, key, false);
    this.markSolo(ref, head);
    this.log(`${ref}: stale again after grouped recheck (${res.why}); falling back to solo check`);
    return { action: 'solo', why: res.why };
  }

  /** Record that `ref` at `head` merged into trunk (with optional `mergeSha` so its batch partner excludes it). */
  noteMerged(ref: string, head: string, mergeSha?: string): void {
    const key = memberKey(ref, head);
    this.soloFallback.delete(key);
    this.letGo.delete(key);
    this.pending = this.pending.filter((m) => memberKey(m.ref, m.head) !== key);
    const batch = this.findBatch(key);
    if (batch) {
      if (mergeSha) batch.mergedPartnerShas.add(mergeSha.toLowerCase());
      this.removeMemberFromBatch(batch, key, true);
    }
    this.save();
  }

  /** Record that merging `ref` at `head` failed after a passed batch; remove from batch and mark solo fallback. */
  noteFailedMerge(ref: string, head: string): void {
    const key = memberKey(ref, head);
    const batch = this.findBatch(key);
    if (batch) this.removeMemberFromBatch(batch, key, false);
    this.markSolo(ref, head);
  }

  /** Advance active batches and pair/flush pending PRs. Safe to call twice per BlockerWatch tick. */
  async tick(): Promise<void> {
    try {
      await this.advance();
    } finally {
      this.save();
    }
  }

  private async advance(): Promise<void> {
    const now = this.now();
    // Prune stale soloFallback entries older than 6 h so memory stays bounded.
    for (const [k, at] of this.soloFallback) {
      if (now - at > 6 * 3600_000) this.soloFallback.delete(k);
    }
    for (const [k, at] of this.letGo) {
      if (now - at > LET_GO_MS) this.letGo.delete(k);
    }

    // 1. Advance active batches.
    for (const batch of [...this.batches.values()]) {
      await this.advanceBatch(batch, now);
    }

    // 2. Prune pending members whose wait ended.
    if (this.d.isStillWaiting) {
      this.pending = this.pending.filter((m) => this.stillWaits(m));
    }

    // 3. If disabled via live config, flush every pending PR to solo immediately.
    if (!this.enabled()) {
      for (const m of this.pending) this.markSolo(m.ref, m.head);
      this.pending = [];
      return;
    }

    // 4. Pair pending PRs within the same repo (K = GROUP_RECHECK_SIZE = 2).
    const byRepo = new Map<string, GroupedRecheckMember[]>();
    for (const m of this.pending) {
      const k = m.repo.toLowerCase();
      const list = byRepo.get(k) ?? [];
      list.push(m);
      byRepo.set(k, list);
    }
    const stillPending: GroupedRecheckMember[] = [];
    for (const list of byRepo.values()) {
      let i = 0;
      while (i + GROUP_RECHECK_SIZE <= list.length) {
        const a = list[i];
        const b = list[i + 1];
        const outcome = await this.startPair(a, b, now);
        if (outcome === 'started') {
          i += 2;
        } else if (outcome === 'a-conflict') {
          // A conflicted with main -> A falls back to solo (wakes worker); keep B to pair with next PR if any.
          this.markSolo(a.ref, a.head);
          list.splice(i, 1);
        } else {
          // B conflicted with A/main or unexpected API error -> both fall back to their own solo checks.
          this.markSolo(a.ref, a.head);
          this.markSolo(b.ref, b.head);
          i += 2;
        }
      }
      // Handle lone remaining pending PR (if any).
      while (i < list.length) {
        const lone = list[i++];
        const waited = now - lone.enqueuedAt;
        const idle = this.d.hasIdleRunner?.(lone.repo) ?? false;
        if (idle || waited >= GROUP_RECHECK_WAIT_MS) {
          this.markSolo(lone.ref, lone.head);
          this.log(`flushed lone ${lone.ref} to solo recheck (${idle ? 'idle runner available' : `waited ${Math.round(waited / 1000)}s`})`);
        } else {
          stillPending.push(lone);
        }
      }
    }
    this.pending = stillPending;
  }

  /**
   * Why a worker's merge by hand must not run now, or undefined. Held: the pull request waits for, is in or has just passed a
   * pair test, and the merge step takes it from there. Let go: its request stopped waiting while it was held (a restart
   * resumed its worker), so it is green on an old trunk only; a new head or a new wait gets it tested. `head` is the commit
   * the command insists on: a pull request that has moved past the tested commit is not held.
   */
  mergeRefusal(q: { repo?: string; pr?: number; head?: string; graphql?: boolean }): string | undefined {
    if (!this.enabled() || this.d.mergeBlock?.() === 'off') return undefined;
    const held = [...this.pending, ...[...this.batches.values()].flatMap((b) => b.members)].map((m) => memberKey(m.ref, m.head));
    // A GraphQL merge names its pull request by node id only, so any pair holds it.
    if (q.graphql)
      return held.length ? 'pair tests are running, and a GraphQL merge does not say which pull request it is for (w10758). Merge with ff-pr merge, or gh pr merge <number>.' : undefined;
    if (!q.repo || !q.pr) return undefined;
    const ref = `${q.repo}#${q.pr}`.toLowerCase();
    const is = (key: string) => key.startsWith(`${ref}@${(q.head ?? '').toLowerCase()}`);
    if (held.some(is))
      return `${q.repo}#${q.pr} is held for a pair test: its checks are green on an older main, and FF Factory is testing it with today's main and merges it by itself on green (about 20 min; w10758). Do not merge it by hand. If your request does not wait on its CI any more, call blocked_on for ci:${q.repo}#${q.pr} again and end your turn.`;
    if ([...this.letGo.keys()].some(is))
      return `${q.repo}#${q.pr}'s pair test was stopped because your request no longer waited on it, so this commit is green on an older main only (w10758). Run ff-pr push --merge-base, call blocked_on for its CI with the new head, and merge when that is green.`;
    return undefined;
  }

  /** Expose active batches for inspection/tests. */
  activeBatches(): readonly GroupedRecheckBatch[] {
    return [...this.batches.values()];
  }

  private findBatch(key: string): GroupedRecheckBatch | undefined {
    for (const b of this.batches.values()) {
      if (b.members.some((m) => memberKey(m.ref, m.head) === key)) return b;
    }
    return undefined;
  }

  private removeMemberFromBatch(batch: GroupedRecheckBatch, key: string, merged: boolean): void {
    if (!merged) for (const m of batch.members) if (memberKey(m.ref, m.head) === key) batch.leftUnmerged.add(m.pr);
    batch.members = batch.members.filter((m) => memberKey(m.ref, m.head) !== key);
    if (!batch.members.length) this.batches.delete(batch.id);
  }

  /** Whether the request still waits on this pull request at this head; one that does not is noted, for mergeRefusal. */
  private stillWaits(m: GroupedRecheckMember): boolean {
    if (!this.d.isStillWaiting || this.d.isStillWaiting(m.workId, m.ref, m.head)) return true;
    this.letGo.set(memberKey(m.ref, m.head), this.now());
    return false;
  }

  private markSolo(ref: string, head: string): void {
    this.soloFallback.set(memberKey(ref, head), this.now());
    this.save();
  }

  private async startPair(
    a: GroupedRecheckMember,
    b: GroupedRecheckMember,
    now: number,
  ): Promise<'started' | 'a-conflict' | 'both-solo'> {
    const c = repoCi(a.repo);
    if (!c) return 'both-solo';
    const gh = this.d.gh(a.repo, a.person);
    const getTip = this.d.ops?.trunkTip ?? trunkTip;
    const mkBranch = this.d.ops?.createBranch ?? createBranch;
    const merge = this.d.ops?.mergeIntoBranch ?? mergeIntoBranch;
    const delBranch = this.d.ops?.deleteBranch ?? deleteBranch;
    const runDispatch = this.d.ops?.dispatch ?? ((r, ci, wf, ref) => dispatch(r, ci, wf, ref));

    const id = `gr-${++this.seq}-${now.toString(36)}`;
    // `seq` restarts with the portal; the time keeps a branch name, and so its runs, from ever being another pair's.
    const branch = `${GROUP_RECHECK_BRANCH_PREFIX}${a.pr}-${b.pr}-${this.seq}-${now.toString(36)}`;
    let created = false;
    try {
      const baseMain = await getTip(gh, c);
      await mkBranch(gh, c, branch, baseMain);
      created = true;
      const mA = await merge(gh, c, branch, a.head, `ff-recheck: merge #${a.pr} (${a.head.slice(0, 10)})`);
      if (!mA.ok) {
        this.log(`pair #${a.pr}+#${b.pr}: #${a.pr} conflicts with ${c.trunk}; #${a.pr} -> solo, keeping #${b.pr}`);
        await delBranch(gh, c, branch).catch(() => false);
        return 'a-conflict';
      }
      const mB = await merge(gh, c, branch, b.head, `ff-recheck: merge #${b.pr} (${b.head.slice(0, 10)})`);
      if (!mB.ok) {
        this.log(`pair #${a.pr}+#${b.pr}: #${b.pr} conflicts on combined branch; both -> solo`);
        await delBranch(gh, c, branch).catch(() => false);
        return 'both-solo';
      }
      // GitHub makes no merge commit (204) when B is already contained in A: the tip is then A's merge.
      const batchSha = mB.sha.toLowerCase() === b.head.toLowerCase() ? mA.sha : mB.sha;
      await runDispatch(gh, c, c.gateWorkflow, branch);
      const batch: GroupedRecheckBatch = {
        id,
        repo: c.repo,
        branch,
        baseMain,
        batchSha,
        members: [a, b],
        createdAt: now,
        state: 'running',
        mergedPartnerShas: new Set(),
        leftUnmerged: new Set(),
      };
      this.batches.set(id, batch);
      this.save();
      this.log(`started ${branch} for #${a.pr}+#${b.pr} on ${c.trunk}@${baseMain.slice(0, 10)} -> ${batchSha.slice(0, 10)}`);
      return 'started';
    } catch (e) {
      this.log(`pair #${a.pr}+#${b.pr}: setup failed (${(e as Error).message}); both -> solo`);
      if (created) await delBranch(gh, c, branch).catch(() => false);
      return 'both-solo';
    }
  }

  private async advanceBatch(batch: GroupedRecheckBatch, now: number): Promise<void> {
    const c = repoCi(batch.repo);
    if (!c) {
      this.failBatchToSolo(batch);
      return;
    }
    const gh = this.d.gh(batch.repo, batch.members[0]?.person);
    const delBranch = this.d.ops?.deleteBranch ?? deleteBranch;
    const cancel = this.d.ops?.cancelRun ?? cancelRun;
    const runsOf = this.d.ops?.listRuns ?? listRuns;

    // If a passed batch has members whose wait ended externally, prune them.
    if (batch.state === 'passed') {
      if (this.d.isStillWaiting) {
        for (const m of batch.members.filter((x) => !this.stillWaits(x))) {
          this.removeMemberFromBatch(batch, memberKey(m.ref, m.head), false);
        }
      }
      if (!batch.members.length || !this.enabled()) {
        if (!this.enabled()) {
          for (const m of batch.members) this.markSolo(m.ref, m.head);
        }
        this.batches.delete(batch.id);
      }
      return;
    }

    // Running batch: if kill-switch turned off or any member is no longer waiting at its head, abort and fall back.
    const anyGone = this.d.isStillWaiting
      ? batch.members.filter((m) => !this.stillWaits(m)).length > 0
      : false;
    if (!this.enabled() || anyGone) {
      this.log(`aborting ${batch.branch} (${!this.enabled() ? 'ciGroupedRecheck=off' : 'member no longer waiting'})`);
      if (batch.runId) await cancel(gh, c, batch.runId).catch(() => false);
      await delBranch(gh, c, batch.branch).catch(() => false);
      this.failBatchToSolo(batch);
      return;
    }

    let runs: ActionsRun[];
    try {
      runs = await runsOf(gh, c, c.gateWorkflow, { event: 'workflow_dispatch', branch: batch.branch, per_page: 5 });
    } catch (e) {
      this.log(`${batch.branch}: could not read runs (${(e as Error).message}); retrying next tick`);
      return;
    }

    const run = runs.find((r) => r.head_sha?.toLowerCase() === batch.batchSha.toLowerCase());
    if (!run) {
      // GitHub can resolve the branch to its tip from before the second merge (seen 2026-12-24 on #3267 + #3503): that
      // run tests one pull request alone, so it is cancelled and the run is asked for once more.
      const early = runs.filter((r) => r.head_branch === batch.branch && r.status !== 'completed');
      for (const r of early) await cancel(gh, c, r.id).catch(() => false);
      if (early.length && !batch.redispatched) {
        batch.redispatched = true;
        this.log(`${batch.branch}: run ${early.map((r) => r.id).join(', ')} started on ${early[0]!.head_sha?.slice(0, 10)}, not on the pair's ${batch.batchSha.slice(0, 10)}; cancelled, asking for the run again`);
        await (this.d.ops?.dispatch ?? ((g, ci, wf, ref) => dispatch(g, ci, wf, ref)))(gh, c, c.gateWorkflow, batch.branch).catch((e) =>
          this.log(`${batch.branch}: could not ask for the run again (${(e as Error).message})`),
        );
        return;
      }
      if (now - batch.createdAt >= GROUP_RECHECK_NO_RUN_MS) {
        this.log(`${batch.branch}: no workflow run appeared within ${GROUP_RECHECK_NO_RUN_MS / 60_000} min; both -> solo`);
        await delBranch(gh, c, batch.branch).catch(() => false);
        this.failBatchToSolo(batch);
      }
      return;
    }
    batch.runId = run.id;

    if (run.status !== 'completed') {
      if (now - batch.createdAt >= GROUP_RECHECK_TIMEOUT_MS) {
        this.log(`${batch.branch}: timed out after ${GROUP_RECHECK_TIMEOUT_MS / 60_000} min; cancelling and falling back to solo`);
        await cancel(gh, c, run.id).catch(() => false);
        await delBranch(gh, c, batch.branch).catch(() => false);
        this.failBatchToSolo(batch);
      }
      return;
    }

    // Completed: always clean up the temporary branch.
    await delBranch(gh, c, batch.branch).catch(() => false);

    if (run.conclusion === 'success') {
      batch.state = 'passed';
      this.log(`${batch.branch}: PASSED (run ${run.id}); releasing ${batch.members.map((m) => `#${m.pr}`).join(' + ')} for merge`);
    } else {
      this.log(`${batch.branch}: ${run.conclusion ?? 'failed'} (run ${run.id}); falling back ${batch.members.map((m) => `#${m.pr}`).join(' + ')} to solo checks`);
      this.failBatchToSolo(batch);
    }
  }

  private failBatchToSolo(batch: GroupedRecheckBatch): void {
    for (const m of batch.members) this.markSolo(m.ref, m.head);
    this.batches.delete(batch.id);
  }
}
