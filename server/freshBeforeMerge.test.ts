// w10154: tests of pre-merge freshness check (server/freshBeforeMerge.ts) and its BlockerWatch wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assessPreMergeFreshness, checkPreMergeFreshness, ciFreshRecheckMaxOf, ffuSrcCratesOf, hasCrateOverlap, isFullFfuFile, MAX_FRESH_RECHECKS } from './freshBeforeMerge.ts';
import { repoCi } from './repoCi.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { setup, mergeOnGreenArm, putRequests } from './orchestratorsTestKit.ts';
import type { Runner } from './githubTokens.ts';
import type { GroupedRecheck } from './groupedRecheck.ts';

test('w10154: ffuSrcCratesOf and hasCrateOverlap detect overlapping src/ crates and FULL files', () => {
  assert.equal(isFullFfuFile('Cargo.lock'), true);
  assert.equal(isFullFfuFile('.github/workflows/ci.yml'), true);
  assert.equal(isFullFfuFile('crates/ffu-ui/build.rs'), true);
  assert.equal(isFullFfuFile('crates/ffu-ui/src/tooltip.rs'), false);

  // Sim crates collapse into one ffu-sim group (w8800).
  assert.deepEqual([...ffuSrcCratesOf(['crates/ffu-sim-content/src/lib.rs', 'crates/ffu-ui/tests/it/foo.rs'])], ['ffu-sim']);

  // Real 2026-12-22 clash #2953 (#hud.rs) vs #2943 (frame_loop.rs): both touch ffu-client/src/.
  const c1 = hasCrateOverlap(['crates/ffu-client/src/hud.rs', 'crates/ffu-ui/src/hud.rs'], ['crates/ffu-client/src/frame_loop.rs']);
  assert.equal(c1.overlap, true);
  assert.deepEqual(c1.crates, ['ffu-client']);

  // Unrelated crates on main -> no overlap.
  const c2 = hasCrateOverlap(['crates/ffu-ui/src/hud.rs'], ['crates/ffu-audio/src/lib.rs', 'docs/plan.md']);
  assert.equal(c2.overlap, false);

  // Tests-only change on main in same crate -> no overlap.
  const c3 = hasCrateOverlap(['crates/ffu-ui/src/hud.rs'], ['crates/ffu-ui/tests/it/gate.rs']);
  assert.equal(c3.overlap, false);

  // FULL file on main -> overlap.
  const c4 = hasCrateOverlap(['crates/ffu-ui/src/hud.rs'], ['Cargo.lock']);
  assert.equal(c4.overlap, true);
  assert.equal(c4.full, true);
});

test('w10154: checkPreMergeFreshness merges when trunk has not moved, rechecks on overlap, and reports conflict', async () => {
  const c = repoCi('Final-Factory/ffu')!;
  assert.equal(c.freshBeforeMerge, true);
  assert.equal(repoCi('Final-Factory/FinalFactory')?.freshBeforeMerge, undefined);

  const head = '1111111111111111111111111111111111111111';
  const newHead = '2222222222222222222222222222222222222222';

  const makeGh = (o: { commits: unknown[]; mainFiles?: string[]; prFiles?: string[]; updateCode?: number; updateErr?: string }): Runner => {
    return async (_cmd, args) => {
      const joined = args.join(' ');
      if (joined.includes('/actions/workflows/ci.yml/runs')) {
        return { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 1, head_sha: head, created_at: '2026-12-22T12:33:18Z', conclusion: 'success' }] }), stderr: '' };
      }
      if (joined.includes('/commits?sha=main')) {
        return { code: 0, stdout: JSON.stringify(o.commits), stderr: '' };
      }
      if (joined.includes('/compare/')) {
        return { code: 0, stdout: JSON.stringify({ files: (o.mainFiles ?? []).map((filename) => ({ filename })) }), stderr: '' };
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        return { code: 0, stdout: JSON.stringify({ files: (o.prFiles ?? []).map((path) => ({ path })), labels: [], title: 'pr', headRefOid: head }), stderr: '' };
      }
      if (joined.includes('/update-branch')) {
        return { code: o.updateCode ?? 0, stdout: '', stderr: o.updateErr ?? '' };
      }
      if (joined.includes('/pulls/2970')) {
        return { code: 0, stdout: JSON.stringify({ head: newHead, state: 'open' }), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: `unexpected: ${joined}` };
    };
  };

  // 1. Trunk did not move -> merge immediately.
  const r1 = await checkPreMergeFreshness(makeGh({ commits: [] }), c, 2970, head);
  assert.equal(r1.action, 'merge');

  // 2. Trunk moved in unrelated crate -> merge immediately.
  const r2 = await checkPreMergeFreshness(
    makeGh({
      commits: [{ sha: 'bbbb', parents: [{ sha: 'aaaa' }] }],
      mainFiles: ['crates/ffu-audio/src/lib.rs'],
      prFiles: ['crates/ffu-ui/src/tooltip.rs'],
    }),
    c,
    2970,
    head,
  );
  assert.equal(r2.action, 'merge');

  // 3. Trunk moved in overlapping src/ crate -> update-branch & recheck.
  const r3 = await checkPreMergeFreshness(
    makeGh({
      commits: [{ sha: 'bbbb', parents: [{ sha: 'aaaa' }] }],
      mainFiles: ['crates/ffu-ui/src/tooltip.rs'],
      prFiles: ['crates/ffu-ui/src/tooltip.rs'],
    }),
    c,
    2970,
    head,
  );
  assert.equal(r3.action, 'recheck');
  if (r3.action === 'recheck') {
    assert.equal(r3.newHead, newHead);
    assert.deepEqual(r3.crates, ['ffu-ui']);
  }

  // 4. update-branch conflicts -> report conflict.
  const r4 = await checkPreMergeFreshness(
    makeGh({
      commits: [{ sha: 'bbbb', parents: [{ sha: 'aaaa' }] }],
      mainFiles: ['crates/ffu-ui/src/tooltip.rs'],
      prFiles: ['crates/ffu-ui/src/tooltip.rs'],
      updateCode: 1,
      updateErr: 'gh: merge conflict between base and head (HTTP 422)',
    }),
    c,
    2970,
    head,
  );
  assert.equal(r4.action, 'conflict');

  // 5. Async 202 update-branch: prHead returns old head twice before advancing -> polls and returns recheck.
  let headReads = 0;
  let sleeps = 0;
  const asyncGh: Runner = async (cmd, args) => {
    const joined = args.join(' ');
    if (joined.includes('/pulls/2970') && !joined.includes('/update-branch')) {
      headReads++;
      return { code: 0, stdout: JSON.stringify({ head: headReads < 3 ? head : newHead, state: 'open' }), stderr: '' };
    }
    return makeGh({
      commits: [{ sha: 'bbbb', parents: [{ sha: 'aaaa' }] }],
      mainFiles: ['crates/ffu-ui/src/tooltip.rs'],
      prFiles: ['crates/ffu-ui/src/tooltip.rs'],
    })(cmd, args);
  };
  const r5 = await checkPreMergeFreshness(asyncGh, c, 2970, head, async () => {
    sleeps++;
  });
  assert.equal(r5.action, 'recheck');
  assert.equal(headReads, 3);
  assert.equal(sleeps, 2);
  if (r5.action === 'recheck') assert.equal(r5.newHead, newHead);
});

test('w10154: BlockerWatch defers stale merge-on-green PR via moveCiHead and caps automatic rechecks', async (t) => {
  const { store, o } = setup(t);
  mergeOnGreenArm(o, () => true);
  const ref = 'Final-Factory/ffu#2970';
  const h1 = '1111111111111111111111111111111111111111';
  const h2 = '2222222222222222222222222222222222222222';
  const h3 = '3333333333333333333333333333333333333333';
  let clock = Date.parse('2026-12-22T12:00:00Z');
  const nowIso = new Date(clock).toISOString();
  putRequests(store, [{
    id: 'w9001',
    title: 'ffu pr',
    status: 'blocked',
    blocked: {
      kind: 'ci',
      ref,
      head: h1,
      what: 'CI',
      by: 's1',
      at: nowIso,
      mergeOnGreen: { head: h1, headRef: 'w10088', session: 's1', report: 'DONE: w9001\nLearned: nothing new' },
    },
  }]);
  const w = store.work.get('w9001')!;

  const merges: string[] = [];
  let checks = 0;
  let currentHead = h1;
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => clock,
    prHealth: async () => ({ state: 'open', head: currentHead, headRef: 'w10088', headRepo: 'Final-Factory/ffu' }),
    ci: async (_r, _p, head) => ({ done: true, green: true, head, text: 'all green' }),
    merge: async (_r, head) => {
      merges.push(head);
    },
    freshCheck: async () => {
      checks++;
      if (checks === 1) {
        currentHead = h2;
        return { action: 'recheck', newHead: h2, crates: ['ffu-ui'], why: 'main moved in ffu-ui' };
      }
      if (checks === 2) {
        currentHead = h3;
        return { action: 'recheck', newHead: h3, crates: ['ffu-ui'], why: 'main moved in ffu-ui again' };
      }
      return { action: 'recheck', newHead: '4444444444444444444444444444444444444444', crates: ['ffu-ui'], why: 'would livelock' };
    },
  });

  // Tick 1: stale -> deferred, head moved h1 -> h2, not merged.
  await watch.tick();
  assert.equal(merges.length, 0);
  assert.equal(store.work.get(w.id)!.blocked!.head, h2);
  assert.equal(store.work.get(w.id)!.blocked!.mergeOnGreen!.head, h2);

  // Tick 2: still stale -> deferred 2nd time, head moved h2 -> h3, not merged.
  clock += 3 * 60_000;
  await watch.tick();
  assert.equal(merges.length, 0);
  assert.equal(store.work.get(w.id)!.blocked!.head, h3);

  // Tick 3: MAX_FRESH_RECHECKS (2) reached -> merges at h3 without livelocking.
  clock += 3 * 60_000;
  await watch.tick();
  assert.equal(checks, MAX_FRESH_RECHECKS);
  assert.deepEqual(merges, [h3]);
});

test('w10758: ciFreshRecheckMaxOf defaults to 2, accepts 0..5, and BlockerWatch respects live changes', async (t) => {
  assert.equal(ciFreshRecheckMaxOf(undefined), 2);
  assert.equal(ciFreshRecheckMaxOf(null), 2);
  assert.equal(ciFreshRecheckMaxOf(0), 0);
  assert.equal(ciFreshRecheckMaxOf(1), 1);
  assert.equal(ciFreshRecheckMaxOf(5), 5);
  assert.equal(ciFreshRecheckMaxOf(-1), 2);
  assert.equal(ciFreshRecheckMaxOf(6), 2);
  assert.equal(ciFreshRecheckMaxOf(1.5), 2);
  assert.equal(ciFreshRecheckMaxOf('1'), 2);

  const { store, o } = setup(t);
  mergeOnGreenArm(o, () => true);
  const ref = 'Final-Factory/ffu#3168';
  const h1 = '1111111111111111111111111111111111111111';
  const h2 = '2222222222222222222222222222222222222222';
  let clock = Date.parse('2026-12-23T19:00:00Z');
  putRequests(store, [{
    id: 'w9002',
    title: 'ffu pr',
    status: 'blocked',
    blocked: {
      kind: 'ci',
      ref,
      head: h1,
      what: 'CI',
      by: 's1',
      at: new Date(clock).toISOString(),
      mergeOnGreen: { head: h1, headRef: 'w10408', session: 's1', report: 'DONE: w9002\nLearned: nothing new' },
    },
  }]);

  let limit = 1;
  let checks = 0;
  let currentHead = h1;
  const merges: string[] = [];
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => clock,
    freshRecheckMax: () => limit,
    prHealth: async () => ({ state: 'open', head: currentHead, headRef: 'w10408', headRepo: 'Final-Factory/ffu' }),
    ci: async (_r, _p, head) => ({ done: true, green: true, head, text: 'all green' }),
    merge: async (_r, head) => {
      merges.push(head);
    },
    freshCheck: async () => {
      checks++;
      currentHead = h2;
      return { action: 'recheck', newHead: h2, crates: ['ffu-sim'], why: 'main moved in ffu-sim' };
    },
  });

  // With limit = 1: tick 1 rechecks once (h1 -> h2); tick 2 merges at h2 immediately without a 2nd recheck.
  await watch.tick();
  assert.equal(checks, 1);
  assert.equal(merges.length, 0);
  clock += 3 * 60_000;
  await watch.tick();
  assert.equal(checks, 1);
  assert.deepEqual(merges, [h2]);
});

test('w10758: assessPreMergeFreshness filters workflow runs by head_sha and reads per_page=100 commits', async () => {
  const c = repoCi('Final-Factory/ffu')!;
  const head = '917f5d3eb70bb4dbfdab6231c57134d5acd5ff90';
  const seenUrls: string[] = [];
  const gh: Runner = async (_cmd, args) => {
    const joined = args.join(' ');
    seenUrls.push(joined);
    if (joined.includes('/actions/workflows/ci.yml/runs')) {
      return { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 51354172969, head_sha: head, created_at: '2026-12-23T14:18:51Z', conclusion: 'success' }] }), stderr: '' };
    }
    if (joined.includes('/commits?sha=main')) {
      return { code: 0, stdout: JSON.stringify([{ sha: 'dbde001ad8', parents: [{ sha: '460adf14cf' }] }]), stderr: '' };
    }
    if (joined.includes('/compare/')) {
      return { code: 0, stdout: JSON.stringify({ files: [{ filename: 'crates/ffu-sim/src/sector/arms.rs' }] }), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      return { code: 0, stdout: JSON.stringify({ files: [{ path: 'crates/ffu-sim/src/sector/raids.rs' }], labels: [], title: 'pr', headRefOid: head }), stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected: ${joined}` };
  };
  const res = await assessPreMergeFreshness(gh, c, 3107, head);
  assert.equal(res.action, 'stale');
  assert.ok(seenUrls.some((u) => u.includes(`head_sha=${head}`)), 'listRuns should filter by head_sha for 40-char SHA');
  assert.ok(seenUrls.some((u) => u.includes('per_page=100')), 'commits query should use per_page=100');
});

test('w10758: the finished-CI sweep leaves a PR held for a grouped recheck blocked for as long as its pair runs', async (t) => {
  const { store, o } = setup(t);
  mergeOnGreenArm(o, () => true);
  const ref = 'Final-Factory/ffu#3191';
  const head = '1111111111111111111111111111111111111111';
  let clock = Date.parse('2026-12-24T04:16:00Z');
  const blocked = { kind: 'ci' as const, ref, head, what: 'CI', by: 's1', at: new Date(clock).toISOString() };
  putRequests(store, [
    { id: 'w9003', title: 'ffu pr', status: 'blocked', blocked: { ...blocked, mergeOnGreen: { head, headRef: 'w10421', session: 's1', report: 'DONE: w9003\nLearned: nothing new' } } },
  ]);
  const held: string[] = ['pending', 'running'];
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => clock,
    prHealth: async () => ({ state: 'open', head, headRef: 'w10421', headRepo: 'Final-Factory/ffu' }),
    ci: async () => ({ done: true, green: true, head, text: 'all green' }),
    groupedRecheck: { enabled: () => true, tick: async () => {}, status: () => held[clock > Date.parse('2026-12-24T04:19:00Z') ? 1 : 0] } as unknown as GroupedRecheck,
  });
  for (let min = 0; min <= 40; min += 2) {
    await watch.tick();
    assert.equal(store.work.get('w9003')!.status, 'blocked', `still held ${min} min after its CI finished`);
    assert.match(store.work.get('w9003')!.blocked!.read!.text, /together with another pull request.*do not merge it by hand/);
    clock += 2 * 60_000;
  }
});

for (const [name, ends, verify, want] of [
  ['passes', 'ready', 'merge', { merged: 1, solo: 0 }],
  ['ends without covering it', 'solo', 'merge', { merged: 0, solo: 1 }],
  ['passes but its merge step keeps failing', 'ready', 'throw', { merged: 0, solo: 0 }],
] as const) {
  test(`w10758: a pair that ${name} in a look's last step, long after the look before, goes to the merge step before the sweep`, async (t) => {
    const { store, o } = setup(t);
    mergeOnGreenArm(o, () => true);
    const unblocked: string[] = [];
    const unblock = o.unblock.bind(o);
    o.unblock = (id, why) => {
      unblocked.push(id);
      return unblock(id, why);
    };
    const ref = 'Final-Factory/ffu#3362';
    const head = '4444444444444444444444444444444444444444';
    let clock = Date.parse('2026-12-24T21:10:00Z');
    putRequests(store, [
      {
        id: 'w9005',
        title: 'ffu pr',
        status: 'blocked',
        blocked: { kind: 'ci' as const, ref, head, what: 'CI', by: 's1', at: new Date(clock).toISOString(), mergeOnGreen: { head, headRef: 'w10709', session: 's1', report: 'DONE: w9005\nLearned: nothing new' } },
      },
    ]);
    const merged: string[] = [];
    const solo: string[] = [];
    let status = 'running';
    let ticks = 0;
    const watch = new BlockerWatch({
      store,
      orchestrators: o,
      now: () => clock,
      prHealth: async () => ({ state: 'open', head, headRef: 'w10709', headRepo: 'Final-Factory/ffu' }),
      ci: async () => ({ done: true, green: true, head, text: 'all green' }),
      freshCheck: async (r) => {
        solo.push(r);
        return { action: 'recheck', newHead: '5555555555555555555555555555555555555555', crates: ['ffu-client'], why: 'main moved in ffu-client' };
      },
      merge: async (r) => void merged.push(r),
      groupedRecheck: {
        enabled: () => true,
        // Two ticks a look, before and after the judging: the pair ends in the second look's second tick.
        tick: async () => void (++ticks === 4 && (status = ends)),
        status: () => status,
        verifyReadyToMerge: async () => {
          if (verify === 'throw') throw new Error('gh: HTTP 502');
          return { action: 'merge' };
        },
        noteMerged: () => {},
        noteFailedMerge: () => {},
      } as unknown as GroupedRecheck,
    });
    await watch.tick();
    clock += 9 * 60_000;
    await watch.tick();
    assert.equal(status, ends);
    assert.deepEqual(unblocked, [], 'the look that ends the pair does not sweep its wait');
    clock += 3 * 60_000;
    await watch.tick();
    assert.deepEqual({ merged: merged.length, solo: solo.length }, want);
    if (verify !== 'throw') return;
    assert.deepEqual(unblocked, []);
    clock += 3 * 60_000;
    await watch.tick();
    assert.deepEqual(unblocked, ['w9005'], 'the backstop still wakes the worker of a clear that keeps throwing');
  });
}

test('w10758: a pair whose run does not cover the merge is no recheck: the PR gets its solo check even one below the cap', async (t) => {
  const { store, o } = setup(t);
  const merged: string[] = [];
  mergeOnGreenArm(o, () => true);
  const ref = 'Final-Factory/ffu#3251';
  const head = '2222222222222222222222222222222222222222';
  putRequests(store, [
    {
      id: 'w9004',
      title: 'ffu pr',
      status: 'blocked',
      blocked: { kind: 'ci' as const, ref, head, what: 'CI', by: 's1', at: new Date().toISOString(), mergeOnGreen: { head, headRef: 'w10471', rechecks: 1, session: 's1', report: 'DONE: w9004\nLearned: nothing new' } },
    },
  ]);
  let verified = 0;
  const solo: string[] = [];
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    prHealth: async () => ({ state: 'open', head, headRef: 'w10471', headRepo: 'Final-Factory/ffu' }),
    ci: async () => ({ done: true, green: true, head, text: 'all green' }),
    freshCheck: async (r) => {
      solo.push(r);
      return { action: 'recheck', newHead: '3333333333333333333333333333333333333333', crates: ['ffu-client'], why: 'main moved in ffu-client' };
    },
    merge: async (r) => {
      merged.push(r);
    },
    groupedRecheck: {
      enabled: () => true,
      tick: async () => {},
      status: () => (verified ? 'solo' : 'ready'),
      verifyReadyToMerge: async () => {
        verified++;
        return { action: 'solo', why: 'its pair partner #3208 did not merge' };
      },
      noteMerged: () => {},
      noteFailedMerge: () => {},
    } as unknown as GroupedRecheck,
  });
  await watch.tick();
  assert.equal(verified, 1);
  assert.deepEqual(solo, [ref]);
  assert.deepEqual(merged, []);
});
