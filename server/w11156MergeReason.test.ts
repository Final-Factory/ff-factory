// w11156: each portal merge of a repo with freshBeforeMerge says once in the journal why it merged without a further recheck.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BatchReverts, type RevertGh } from './batchRevert.ts';
import { BlockerWatch, type BlockerWatchDeps } from './blockerWatch.ts';
import { setGithubTokens, type GithubTokens, type Runner } from './githubTokens.ts';
import type { GroupedRecheck } from './groupedRecheck.ts';
import { mergeOnGreenArm, putRequests, setup } from './orchestratorsTestKit.ts';

const REF = 'Final-Factory/ffu#3107';
const HEAD = '1111111111111111111111111111111111111111';
const NEXT = '2222222222222222222222222222222222222222';
const SAYS = 'without a further freshness recheck';

type T = Parameters<typeof setup>[0] & { after: (fn: () => void) => void };

/** Keeps what the portal would write to its journal. */
function journal(t: T): string[] {
  const lines: string[] = [];
  const { log, warn } = console;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  console.warn = (...a: unknown[]) => void lines.push(a.join(' '));
  t.after(() => Object.assign(console, { log, warn }));
  return lines;
}

function watchOf(t: T, over: Partial<BlockerWatchDeps> = {}, o2: { rechecks?: number; otherGate?: boolean; paused?: boolean; trunkFix?: boolean; noMove?: boolean } = {}) {
  const { store, o } = setup(t);
  mergeOnGreenArm(o, () => true);
  let clock = Date.parse('2026-12-24T12:00:00Z');
  const at = new Date(clock).toISOString();
  putRequests(store, [
    {
      id: 'w9001',
      title: 'ffu pr',
      status: 'blocked',
      blocked: { kind: 'ci', ref: REF, head: HEAD, what: 'CI', by: 'worker s1', at, mergeOnGreen: { head: HEAD, headRef: 'w10003', session: 's1', report: 'DONE: w9001\nLearned: nothing new', ...(o2.rechecks ? { rechecks: o2.rechecks } : {}) } },
      ...(o2.otherGate ? { alsoBlocked: [{ kind: 'ci' as const, ref: 'Final-Factory/ffu#9', head: NEXT, what: 'CI', by: 'worker s2', at }] } : {}),
    },
  ]);
  Object.assign(o, {
    ...(o2.paused ? { ciQueuePaused: () => true } : {}),
    ...(o2.trunkFix ? { isTrunkFixWork: () => true } : {}),
    ...(o2.noMove ? { moveCiHead: undefined } : {}),
  });
  const merges: string[] = [];
  let head = HEAD;
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => clock,
    prHealth: async () => ({ state: 'open', head, headRef: 'w10003', headRepo: 'Final-Factory/ffu' }),
    ci: async (r, _p, h) => (r === REF ? { done: true, green: true, head: h, text: 'all green' } : { done: false, head: h, text: 'running' }),
    pr: async () => ({ state: merges.length ? 'merged' : 'open', text: '' }),
    merge: async (_r, h) => void merges.push(h),
    freshCheck: async () => {
      head = NEXT;
      return { action: 'recheck', newHead: NEXT, crates: ['ffu-sim'], why: 'main moved in ffu-sim' };
    },
    ...over,
  });
  const look = async () => {
    await watch.tick();
    clock += 3 * 60_000;
  };
  return { look, merges };
}

const grouped = (status: string, why?: string) =>
  ({ enabled: () => true, tick: async () => {}, status: () => status, verifyReadyToMerge: async () => ({ action: 'merge', why }), noteMerged: () => {}, noteFailedMerge: () => {} }) as unknown as GroupedRecheck;

const line = (reason: string, used: string) => `blocker watch: w9001: merged ${REF} at ${HEAD.slice(0, 10)} ${SAYS}: ${reason}; rechecks used ${used}`;

const EXITS: [string, Parameters<typeof watchOf>[1], Parameters<typeof watchOf>[2], string][] = [
  ['the CI queue is paused', {}, { paused: true, rechecks: 1 }, line('the CI queue is paused (a CI hold is on)', '1/2')],
  ['it fixes a red trunk', {}, { trunkFix: true }, line('it fixes a red trunk', '0/2')],
  ['the recheck cap is reached', {}, { rechecks: 2 }, line('the recheck cap is reached', '2/2')],
  ['rechecks are switched off', { freshRecheckMax: () => 0 }, {}, line('automatic rechecks are off (ciFreshRecheckMax 0)', '0/0')],
  ['its grouped recheck passed', { groupedRecheck: grouped('ready', 'main moved only by grouped recheck partner') }, {}, line('its grouped recheck passed (main moved only by grouped recheck partner)', '0/2')],
  ['the solo check finds nothing stale', { freshCheck: async () => ({ action: 'merge', why: 'main has not moved since gate started' }) }, { rechecks: 1 }, line('main has not moved since gate started', '1/2')],
  ['stale, with no way to move its CI wait', {}, { noMove: true }, line('stale (main moved in ffu-sim), but its CI wait cannot be moved to the new head', '0/2')],
];
for (const [name, over, o2, want] of EXITS) {
  test(`w11156: a merge logs its one reason: ${name}`, async (t) => {
    const lines = journal(t);
    const s = watchOf(t, over, o2);
    await s.look();
    await s.look();
    assert.deepEqual(s.merges, [HEAD], 'merged once, at its head, as before');
    assert.deepEqual(lines.filter((l) => l.includes(SAYS)), [want]);
  });
}

test('w11156: the assessment before pairing says why it merges', async (t) => {
  const lines = journal(t);
  const gh: Runner = async (_cmd, args) =>
    args.some((a) => a.includes('/actions/workflows/'))
      ? { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 1, head_sha: HEAD, created_at: '2026-12-24T11:00:00Z' }] }), stderr: '' }
      : { code: 0, stdout: '[]', stderr: '' };
  setGithubTokens({ runner: () => gh } as unknown as GithubTokens);
  t.after(() => setGithubTokens(undefined));
  const s = watchOf(t, { groupedRecheck: grouped('none') });
  await s.look();
  assert.deepEqual(s.merges, [HEAD]);
  assert.deepEqual(lines.filter((l) => l.includes(SAYS)), [line('main has not moved since gate started', '0/2')]);
});

test("w11156: a merge while another worker's gate still holds the request logs its reason too", async (t) => {
  const lines = journal(t);
  const s = watchOf(t, {}, { otherGate: true, rechecks: 2 });
  await s.look();
  assert.deepEqual(s.merges, [HEAD]);
  assert.deepEqual(lines.filter((l) => l.includes(SAYS)), [line('the recheck cap is reached', '2/2')]);
});

test('w11156: a pull request that waits for its pair or its recheck logs no merge reason, however many looks it waits', async (t) => {
  const lines = journal(t);
  const s = watchOf(t, { groupedRecheck: grouped('running') });
  for (let i = 0; i < 10; i++) await s.look();
  const solo = watchOf(t);
  await solo.look();
  assert.deepEqual([...s.merges, ...solo.merges], []);
  assert.deepEqual(lines.filter((l) => l.includes(SAYS)), []);
});

test('w11156: a merge that failed on a GitHub error is no merge line, but its failure carries the reason (it may have landed)', async (t) => {
  const lines = journal(t);
  let tries = 0;
  const s = watchOf(t, {
    merge: async () => {
      if (!tries++) throw new Error('gh pr merge: HTTP 502: Bad Gateway');
    },
  }, { rechecks: 2 });
  await s.look();
  await s.look();
  assert.equal(tries, 2);
  const said = lines.filter((l) => l.includes(SAYS));
  assert.equal(said.length, 2);
  assert.match(said[0], /failed \(try 1 of \d+, transient; trying again next tick\) \(without a further freshness recheck: the recheck cap is reached; rechecks used 2\/2\): .*502/);
  assert.equal(said[1], line('the recheck cap is reached', '2/2'));
});

test('w11156: an automatic revert of a repo with freshBeforeMerge says it is never rechecked; another repo says nothing', async (t) => {
  const lines = journal(t);
  for (const repo of ['Final-Factory/ffu', 'Final-Factory/FinalFactory']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11156-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const gh: RevertGh = {
      open: async () => ({ number: 5000, url: `https://github.com/${repo}/pull/5000` }),
      view: async () => ({ state: 'OPEN', head: HEAD }),
      contains: async () => true,
      checks: async () => ({ done: true, green: true, text: 'all green', head: HEAD }),
      merge: async () => {},
    };
    const r = new BatchReverts({ dataDir: dir, person: () => 'ben', toOps: () => {}, gh });
    await r.open({ repo, pr: 1234, body: 'Reverts #1234.', by: 'the batch' });
    assert.deepEqual(await r.tick(), [`${repo}#5000: merged on green`]);
  }
  const merged = lines.filter((l) => l.startsWith('batch reverts: merged'));
  assert.equal(merged.length, 2);
  assert.equal(merged[0], `batch reverts: merged Final-Factory/ffu#5000 at ${HEAD.slice(0, 10)}, the revert of PR #1234 ${SAYS}: an automatic revert is never rechecked; rechecks used 0 (none apply)`);
  assert.ok(!merged[1].includes(SAYS));
});
