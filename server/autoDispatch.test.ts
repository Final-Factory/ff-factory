import test from 'node:test';
import assert from 'node:assert/strict';
import type { WorkItem } from '../shared/types.ts';
import {
  AutoDispatchTracker,
  assessWork,
  autoDispatchMode,
  autoDispatchPrompt,
  autoDispatchSmallReason,
  classifyDispatcherNotice,
  hasJudgementSignals,
  planSummary,
  type AutoDispatchAssessContext,
} from './autoDispatch.ts';
import { BEN, setup, setupOnMachine, until } from './orchestratorsTestKit.ts';

const baseWork = (overrides: Partial<WorkItem> = {}): WorkItem => ({
  id: 'w9999',
  title: 'Fix belt splitter throughput',
  brief: 'Fix the belt splitter throughput regression in BeltSplitter.cs and add an EditMode test.',
  priority: 'normal',
  keys: [],
  requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
  requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
  humanAsked: true,
  status: 'new',
  createdAt: '2026-12-14T20:00:00.000Z',
  updatedAt: '2026-12-14T20:00:00.000Z',
  sessionIds: [],
  needs: 'game',
  overlaps: [],
  asks: 0,
  log: [],
  ...overrides,
});

const cleanCtx = (overrides: Partial<AutoDispatchAssessContext> = {}): AutoDispatchAssessContext => ({
  blockingOverlapsCount: 0,
  allOverlapsCount: 0,
  crashPeersCount: 0,
  liveWorkersCount: 0,
  openRelatedLiveWorker: false,
  machineIds: ['beast', 'lothdesktop', 'biscuit', 'm3', 'm5'],
  pinIds: [],
  allPinnedAway: false,
  fittingMachines: [{ id: 'lothdesktop', sandbox: 'lothdesktop/slot1' }],
  pickBest: (ids) => (ids.length ? { id: ids[0]!, why: 'lowest load' } : undefined),
  unfitSummary: '',
  ...overrides,
});

// ---------------------------------------------------------------- notice classifier

test('classifyDispatcherNotice suppresses purely informational no-op notices', () => {
  const suppressed: [string, string][] = [
    ["[machines] m5's daemon has an update available (it runs 8ca849da8, this portal a32ad4301). It keeps taking...", 'daemon_update_available'],
    ["[machines] biscuit's daemon is connected. Still running there (not interrupted): \"w8879: ...\" (6fb83de4).", 'daemon_connected_clean'],
    ['[machines] the light agent folder m3/agent9 is kept: delete refused: light folder agent9 holds work its remotes lack', 'light_folder_kept'],
    ['[machines] 3e8ab24e "w8651: Take sweep blind on m3" resumes in its own light agent folder m3/agent6', 'worker_resumed_auto'],
    ['[machines] m3: resumed a3e98f9f after its agent host died mid-turn at 21:36Z', 'worker_resumed_auto'],
    ['[machines] released lothdesktop/slot3 for w9016 (high) from worker a4bd41b7', 'sandbox_or_worker_auto'],
    ['[machines] w5616 moved from lothdesktop/slot2 to m5/slot2 as worker 6cc58007', 'sandbox_or_worker_auto'],
    ['[machines] w9192 stayed with worker 81bf20bf on lothdesktop/slot1: pinned (w5976).', 'sandbox_or_worker_auto'],
    ['[machines] timed leg w9001 started on lothdesktop/slot2 (w2055).', 'sandbox_or_worker_auto'],
    ['[sandboxes] lothdesktop: Unity slots: freed 1 Unity slot(s) of "w9209 before release player"', 'unity_slot_freed'],
    ['[unity] machine beast: sandbox slot5: its queued editor start ran at its turn in the bench queue.', 'unity_queued_start_ok'],
    ['[host] No GitHub token for ben. a workers run on m3 found no usable vault GitHub token for ben', 'no_github_token_warning'],
    ['[app restarted] FF Factory restarted (update to a32ad4301). Version 0.1.0. Update OK. No worker sessions needed resuming.', 'app_restarted_clean'],
    ['[machine updates] Portal a32ad4301 deployed and verified, so FF Factory updated the machines\' daemons by itself.', 'machine_updates_clean'],
    ['[work update] w8515 "firewall" (cancelled) from lothsahn: answers the [needs you] question: sent to its worker d31c645a, which resumes with it (nothing for you to do).', 'work_update_already_routed'],
    ['[sandboxes] beast: sandbox slot3: Library cache trim (released): removed 0 files, 0.0 GB, kept 0.0 GB; stopped early (timed out after 600 s), handed back as it is', 'library_cache_trim'],
    ['[sandboxes] lothdesktop: Editor closed for a timed run on loth2800/agent21 (w8880) (w1829); it reopens when that run ends (closed)', 'editor_closed_for_timed'],
    ['[clean-up] The clean-up pass you started on m3 failed: a clean-up pass is already running; try again in a few minutes', 'cleanup_already_running'],
  ];
  for (const [text, rule] of suppressed) {
    const res = classifyDispatcherNotice(text);
    assert.deepEqual(res, { action: 'suppress', rule }, `expected suppress(${rule}) for: ${text}`);
  }
});

test('classifyDispatcherNotice wakes model for every actionable notice', () => {
  const actionable = [
    "[machines] biscuit's daemon is connected. Not resumed: w1234 (abc123): agent limit.",
    '[machines] lothlaptop has been offline for 30 h 46 min with work waiting on it: fefc319e.',
    '[machines] ffu move offer (w7581): worker 57df3889 on lothdesktop/agent36 has waited 51 min',
    '[machines] backstop (w6784): m5 is offline 12 min and machine_daemon restart failed',
    '[sandboxes] beast: disk space critical: 4.1 GB free on F:',
    '[unity] machine beast: sandbox slot1: Unity watch on this machine failed: listing processes failed',
    '[app restarted] FF Factory restarted WITHOUT a clean stop: SIGKILL.',
    '[app restarted] FF Factory restarted (update to a32ad4301). No worker sessions needed resuming. Could not resume: w3741.',
    '[machine updates] Portal e950f7cb7 deployed.\n- beast: FAILED: its update job did not put new code in place.',
    '[work request] w9219 from lothsahn (high): "FFU: prefer DX12 on Intel Arc"',
    '[ledger] Capacity may have freed (worker finished).',
    '[wake_me] Time is up. Your note: Check 25592f94.',
    '[work update] w8913 (active) from ben: note: Cassidy gets LensScout only.',
  ];
  for (const text of actionable) {
    const res = classifyDispatcherNotice(text);
    assert.equal(res.action, 'wake_model', `expected wake_model for: ${text}`);
  }
});

// ---------------------------------------------------------------- work decision classifier & planner

test('assessWork starts clean game work in a free sandbox and agent work in a light folder', () => {
  const gamePlan = assessWork(baseWork({ needs: 'game' }), 'work_request', cleanCtx());
  assert.deepEqual(gamePlan, {
    decision: 'start',
    machine: 'lothdesktop',
    sandbox: 'lothdesktop/slot1',
    needs: 'game',
    why: 'lowest load',
  });

  const agentPlan = assessWork(
    baseWork({ needs: 'agent', repo: 'Final-Factory/ff-factory' }),
    'work_request',
    cleanCtx({ fittingMachines: [{ id: 'm3' }], pickBest: () => ({ id: 'm3', why: 'light agent slot' }) }),
  );
  assert.deepEqual(agentPlan, {
    decision: 'start',
    machine: 'm3',
    needs: 'agent',
    why: 'light agent slot',
  });
});

test('assessWork queues new work when no computer fits, and stays noop for already-queued capacity check', () => {
  const qPlan = assessWork(
    baseWork({ status: 'new' }),
    'work_request',
    cleanCtx({ fittingMachines: [], pinIds: ['lothdesktop'], unfitSummary: 'lothdesktop: 0 free sandboxes' }),
  );
  assert.deepEqual(qPlan, {
    decision: 'queue',
    needs: ['lothdesktop'],
    why: 'lothdesktop: 0 free sandboxes',
  });

  const noopPlan = assessWork(
    baseWork({ status: 'queued' }),
    'capacity_freed',
    cleanCtx({ fittingMachines: [], unfitSummary: 'all full' }),
  );
  assert.deepEqual(noopPlan, {
    decision: 'noop_stay_queued',
    why: 'all full',
  });
});

test('assessWork defers to model on overlaps, intake, gates, live workers, multi-leg pairs, and judgement signals', () => {
  assert.equal(assessWork(baseWork(), 'work_request', cleanCtx({ blockingOverlapsCount: 1 })).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork(), 'work_request', cleanCtx({ allOverlapsCount: 1 })).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork(), 'work_request', cleanCtx({ crashPeersCount: 1 })).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork(), 'work_request', cleanCtx({ gateProblem: 'blocked on w1' })).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork(), 'work_request', cleanCtx({ liveWorkersCount: 1 })).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork(), 'work_request', cleanCtx({ startUnderWay: 'agent' })).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork(), 'work_request', cleanCtx({ openRelatedLiveWorker: true })).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork(), 'work_request', cleanCtx({ pinIds: ['lothlaptop'], allPinnedAway: true })).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork({ source: { kind: 'discord-bug', untrusted: true } }), 'work_request', cleanCtx()).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork({ pair: { legs: 2 } }), 'work_request', cleanCtx()).decision, 'defer_to_model');
  assert.equal(assessWork(baseWork({ declined: ['declined before'] }), 'work_request', cleanCtx()).decision, 'defer_to_model');

  // Textual judgement signals on work_request
  assert.equal(
    hasJudgementSignals(baseWork({ title: 'Prefer DX12 on Intel Arc (after w9217 merges)' })),
    'gate_phrase',
  );
  assert.equal(
    hasJudgementSignals(baseWork({ constraints: 'Please run on opus with high effort' })),
    'model_override_phrase',
  );
  assert.equal(
    hasJudgementSignals(baseWork({ brief: 'Send this to the ops worker over ssh.' })),
    'ops_worker_phrase',
  );
  assert.equal(
    hasJudgementSignals(baseWork({ brief: 'Send to the same worker that did w9196.' })),
    'same_worker_phrase',
  );
  assert.equal(
    hasJudgementSignals(baseWork({ title: 'Fix Metal shader on m3' }), { machineIds: ['m3', 'beast'], pinIds: [] }),
    'unparsed_machine_mention:m3',
  );
  // Once machinePinOf captured m3 in pinIds, it is no longer an unparsed machine mention
  assert.equal(
    hasJudgementSignals(baseWork({ title: 'Fix Metal shader on m3' }), { machineIds: ['m3', 'beast'], pinIds: ['m3'] }),
    undefined,
  );
});

test('assessWork on capacity_freed starts already-triaged queued work without re-triaging filing text', () => {
  const w = baseWork({
    status: 'queued',
    title: 'After w9000 follow-up: clean up shaders',
  });
  const plan = assessWork(w, 'capacity_freed', cleanCtx());
  assert.equal(plan.decision, 'start');
});

test('w11860: autoDispatchSmallReason and assessWork route Small: and worktree-salvage requests to Small tasks, not regular or complex work', () => {
  // 1. Explicitly marked Small in title
  const smallTitle = baseWork({
    title: 'Small: tighten ask_person, set_app_config, and list_work tool descriptions',
    brief: 'Trim redundant wording in the three tool descriptions.',
    needs: 'agent',
  });
  assert.match(autoDispatchSmallReason(smallTitle) ?? '', /^small:/i);
  const smallPlan = assessWork(smallTitle, 'work_request', cleanCtx({ fittingMachines: [{ id: 'beast' }] }));
  assert.equal(smallPlan.decision, 'start');
  assert.match(smallPlan.modelReason ?? '', /^small:/i);
  assert.match(planSummary(smallPlan), /\(small\)$/);

  assert.match(autoDispatchSmallReason(baseWork({ title: '[Small] Update changelog wording' })) ?? '', /^small:/i);
  assert.match(autoDispatchSmallReason(baseWork({ title: 'Small task: check nightly log output' })) ?? '', /^small:/i);

  // 2. Explicitly marked Small in brief
  assert.match(
    autoDispatchSmallReason(baseWork({
      title: '24h post-deploy check',
      brief: 'Check portal logs after deploy.\n\nNote: Read-only measurement check (fits Small tasks).',
    })) ?? '',
    /^small:/i,
  );
  assert.match(
    autoDispatchSmallReason(baseWork({
      title: 'Bump lodash patch version',
      brief: 'Size: Small\nUpdate package.json and run tests.',
    })) ?? '',
    /^small:/i,
  );

  // 3. Routine worktree-salvage jobs (by title or folderSave)
  const salvageByTitle = baseWork({
    title: 'Save or drop the work left in beast/agent12 (from w9800: Architecture redesign of IPC)',
    brief: 'Check uncommitted files in beast/agent12 and push or drop.',
    needs: 'agent',
  });
  assert.equal(autoDispatchSmallReason(salvageByTitle), 'small: routine worktree-salvage job');
  const salvagePlan = assessWork(salvageByTitle, 'work_request', cleanCtx({ fittingMachines: [{ id: 'beast' }], pinIds: ['beast'] }));
  assert.equal(salvagePlan.decision, 'start');
  assert.equal(salvagePlan.modelReason, 'small: routine worktree-salvage job');

  const salvageByField = baseWork({
    title: 'Clean up leftover branch in m3/agent4',
    brief: 'Inspect folder and salvage commits.',
    folderSave: { machine: 'm3', folder: 'agent4', mark: 'abc123', session: 'deadbeef' },
  });
  assert.equal(autoDispatchSmallReason(salvageByField), 'small: routine worktree-salvage job');

  // 4. Regular, security, root-cause, architecture, and complex multi-system requests are NOT auto-downgraded
  const nonSmallCases = [
    baseWork(),
    baseWork({
      title: 'Harden daemonReads security fence against path traversal',
      brief: 'Audit server/daemonReads.ts and close any bypass in path normalization.',
    }),
    baseWork({
      title: 'Root-cause hunt: intermittent desync in multiplayer simulation',
      brief: 'Investigate desync reports across tick determinism and netcode state.',
    }),
    baseWork({
      title: 'Architecture redesign: multi-subsystem IPC protocol',
      brief: 'Design and implement a new cross-repo streaming protocol.',
    }),
    baseWork({
      title: 'Small memory leak in netcode snapshot buffer',
      brief: 'Track down why snapshot buffers retain stale references across reconnects.',
    }),
    baseWork({
      title: 'Estimate Sonnet-class task share and update small-task categorization in portal prompts/docs',
      brief: 'Update MODEL_REASON_HELP so the dispatcher tags Sonnet-class tasks with model_reason "small: <why>".',
    }),
  ];
  for (const w of nonSmallCases) {
    assert.equal(autoDispatchSmallReason(w), undefined, `should not auto-downgrade: ${w.title}`);
    const plan = assessWork(w, 'work_request', cleanCtx());
    assert.equal(plan.decision, 'start');
    assert.equal(plan.modelReason, undefined);
    assert.doesNotMatch(planSummary(plan), /\(small\)$/);
  }

  // 5. Security/root-cause request explicitly marked Small IS routed to Small
  const explicitSmallSecurity = baseWork({
    title: 'Small: fix typo in security fence error message',
    brief: 'Fix spelling mistake in server/daemonReads.ts error text.',
  });
  assert.match(autoDispatchSmallReason(explicitSmallSecurity) ?? '', /^small:/i);
});

// ---------------------------------------------------------------- shadow-mode tracker

test('AutoDispatchTracker records shadow agreements, disagreements, conservative defers, and notice no-ops', () => {
  const logs: string[] = [];
  const tracker = new AutoDispatchTracker({ log: (l) => logs.push(l) });

  // 1. Work AGREE (both start)
  tracker.recordWorkPlan('w1', 'work_request', { decision: 'start', machine: 'm3', needs: 'agent', why: 'lowest load' }, 'shadow');
  const c1 = tracker.observeModelWorkAction({ workId: 'w1', action: 'start', machine: 'm3' });
  assert.equal(c1?.verdict, 'AGREE');

  // 2. Work DISAGREE (code planned start, model blocked)
  tracker.recordWorkPlan('w2', 'work_request', { decision: 'start', machine: 'm3', needs: 'agent', why: 'lowest load' }, 'shadow');
  const c2 = tracker.observeModelWorkAction({ workId: 'w2', action: 'block' });
  assert.equal(c2?.verdict, 'DISAGREE');

  // 3. Work CONSERVATIVE (code deferred, model started normally)
  tracker.recordWorkPlan('w3', 'work_request', { decision: 'defer_to_model', reason: 'overlaps:1' }, 'shadow');
  const c3 = tracker.observeModelWorkAction({ workId: 'w3', action: 'start', machine: 'beast' });
  assert.equal(c3?.verdict, 'CONSERVATIVE');

  // 4. Work AGREE on defer (code deferred, model blocked)
  tracker.recordWorkPlan('w4', 'work_request', { decision: 'defer_to_model', reason: 'gate_phrase' }, 'shadow');
  const c4 = tracker.observeModelWorkAction({ workId: 'w4', action: 'block' });
  assert.equal(c4?.verdict, 'AGREE');

  // 5. Notice AGREE (suppressed notice -> model made no write tool calls)
  tracker.recordNotice({ action: 'suppress', rule: 'light_folder_kept' }, '[machines] the light agent folder m3/agent9 is kept', 'shadow');
  const n1 = tracker.observeDispatcherTurnEnd();
  assert.equal(n1?.verdict, 'AGREE');

  // 6. Notice DISAGREE (suppressed notice -> model called stop_agent)
  tracker.recordNotice({ action: 'suppress', rule: 'daemon_connected_clean' }, "[machines] m3's daemon is connected.", 'shadow');
  tracker.observeModelToolCall('stop_agent');
  const n2 = tracker.observeDispatcherTurnEnd();
  assert.equal(n2?.verdict, 'DISAGREE');

  assert.deepEqual(tracker.stats(), {
    workAgree: 2,
    workConservative: 1,
    workDisagree: 1,
    noticeAgree: 1,
    noticeDisagree: 1,
    liveStarted: 0,
    liveQueued: 0,
    liveDeferred: 0,
    liveFallbacks: 0,
    liveSuppressedNotices: 0,
  });
  assert.ok(logs.some((l) => l.includes('verdict=DISAGREE') && l.includes('work=w2')));
});

test('autoDispatchMode defaults to live and autoDispatchPrompt includes requester, brief, and constraints', () => {
  assert.equal(autoDispatchMode(undefined), 'live');
  assert.equal(autoDispatchMode('off'), 'off');
  assert.equal(autoDispatchMode('shadow'), 'shadow');
  assert.equal(autoDispatchMode('live'), 'live');
  const p = autoDispatchPrompt(baseWork({ constraints: 'Do not touch shaders.' }));
  assert.match(p, /^\[from the orchestrator, for lothsahn\]/);
  assert.match(p, /BeltSplitter\.cs/);
  assert.match(p, /Constraints: Do not touch shaders\./);
});

// ---------------------------------------------------------------- integration tests (shadow & live modes)

test('integration: live mode suppresses informational notices and wakes model on actionable ones', async (t) => {
  const k = setup(t);
  k.cfg.orchestrator.autoDispatch = 'live';
  const dispId = k.dispatcher().info.id;
  k.o.toDispatcher("[machines] m5's daemon has an update available (it runs abc, this portal def).");
  k.o.toDispatcher('[sandboxes] lothdesktop: Unity slots: freed 1 Unity slot(s) of "w9209"');
  k.o.toDispatcher('[host] No GitHub token for ben. fallback to machine gh login.');
  assert.equal(k.agents.autoDispatch.stats().liveSuppressedNotices, 3);
  assert.equal(k.heard(dispId, '[machines]').length, 0);
  assert.equal(k.heard(dispId, '[sandboxes]').length, 0);
  assert.equal(k.heard(dispId, '[host]').length, 0);

  k.o.toDispatcher('[machines] lothlaptop has been offline for 30 h with work waiting on it.');
  await until('dispatcher hears actionable offline alert', () => k.heard(dispId, '[machines]').length === 1);
});

test('integration: live mode queues clean filing without waking dispatcher, preserves [dispatch] trail, and defers judgement cases', async (t) => {
  const k = setup(t);
  k.cfg.orchestrator.autoDispatch = 'live';
  const dispId = k.dispatcher().info.id;
  const benInfo = k.chat(BEN).info;

  // 1. Clean request with no computers having room -> deterministically queued without waking dispatcher
  await k.call(benInfo, 'request_work', {
    title: 'Fix belt splitter throughput',
    brief: 'Fix the belt splitter throughput regression in BeltSplitter.cs and add an EditMode test.',
  });
  await until('w1 queued by auto-dispatch', () => k.store.work.get('w1')?.status === 'queued');
  assert.equal(k.agents.autoDispatch.stats().liveQueued, 1);
  assert.equal(k.heard(dispId, '[work request] w1').length, 0);
  await until('requester orchestrator gets [dispatch] notice', () => k.heard(benInfo.id, '[dispatch] w1').length >= 1);
  assert.ok(k.store.work.get('w1')?.log.some((l) => l.includes('auto-dispatch, w9223')));

  // 2. Request with gate phrase -> deferred to dispatcher model
  await k.call(benInfo, 'request_work', {
    title: 'Prefer DX12 on Intel Arc (after w9217 merges)',
    brief: 'Once w9217 merges, prefer DX12 on Intel Arc on Windows.',
  });
  await until('dispatcher hears w2 because of gate_phrase', () => k.heard(dispId, '[work request] w2').length === 1);
  assert.equal(k.agents.autoDispatch.stats().liveDeferred, 1);
});

test('integration: live mode starts clean game request in a free sandbox without waking dispatcher', async (t) => {
  const k = await setupOnMachine(t);
  k.cfg.orchestrator.autoDispatch = 'live';
  const dispId = k.dispatcher().info.id;
  const benInfo = k.chat(BEN).info;

  await k.call(benInfo, 'request_work', {
    title: 'Fix belt splitter throughput',
    brief: 'Fix the belt splitter throughput regression in BeltSplitter.cs and add an EditMode test.',
  });
  await until('w1 started by auto-dispatch', () => k.store.work.get('w1')?.status === 'active');
  assert.equal(k.agents.autoDispatch.stats().liveStarted, 1);
  assert.equal(k.heard(dispId, '[work request] w1').length, 0);
  await until('requester orchestrator gets [dispatch] started notice', () => k.heard(benInfo.id, '[dispatch] w1').length >= 1);
  assert.equal(k.store.work.get('w1')?.sessionIds.length, 1);
});

test('integration: shadow mode logs plan alongside model and still wakes dispatcher', async (t) => {
  const k = setup(t);
  k.cfg.orchestrator.autoDispatch = 'shadow';
  const dispId = k.dispatcher().info.id;
  const benInfo = k.chat(BEN).info;
  await k.call(benInfo, 'request_work', {
    title: 'Fix belt splitter throughput',
    brief: 'Fix the belt splitter throughput regression in BeltSplitter.cs and add an EditMode test.',
  });
  await until('dispatcher still hears w1 in shadow mode', () => k.heard(dispId, '[work request] w1').length === 1);
  await k.call(k.dispatcher().info, 'decide_work', { id: 'w1', action: 'queue', note: 'No free sandboxes right now.' });
  assert.equal(k.agents.autoDispatch.stats().workAgree, 1);
  assert.equal(k.agents.autoDispatch.stats().workDisagree, 0);
});

test('integration: one shared auto-dispatch path covers multiple projects (Final Factory + Wingman cell)', async (t) => {
  // Project 1: Final Factory (Unity game project, hub/default)
  const ff = await setupOnMachine(t);
  ff.cfg.project = { name: 'Final Factory', unity: true };
  ff.cfg.orchestrator.autoDispatch = 'live';

  // Project 2: Wingman (non-Unity project cell in cellMode)
  const wingman = setup(t);
  wingman.cfg.project = { name: 'Wingman', unity: false };
  wingman.cfg.repo = { url: 'https://github.com/bryding/wingman.git', basePath: wingman.cfg.repo.basePath };
  wingman.cfg.cellMode = { project: 'wingman', hubPeer: '127.0.0.1', secretFile: '' };
  wingman.cfg.orchestrator.autoDispatch = 'live';

  // Both projects suppress brand-agnostic informational notices without waking their dispatchers
  ff.o.toDispatcher('[app restarted] FF Factory restarted (update to abc123). No worker sessions needed resuming.');
  wingman.o.toDispatcher('[app restarted] Wingman restarted (update to abc123). No worker sessions needed resuming.');
  assert.equal(ff.agents.autoDispatch.stats().liveSuppressedNotices, 1);
  assert.equal(wingman.agents.autoDispatch.stats().liveSuppressedNotices, 1);
  assert.equal(ff.heard(ff.dispatcher().info.id, '[app restarted]').length, 0);
  assert.equal(wingman.heard(wingman.dispatcher().info.id, '[app restarted]').length, 0);

  // Project 1 (Final Factory): clean game request starts deterministically on its machine
  const ffBen = ff.chat(BEN).info;
  await ff.call(ffBen, 'request_work', {
    title: 'Fix inserter rotation',
    brief: 'Fix inserter rotation angle on blueprint paste.',
  });
  await until('Final Factory w1 started by auto-dispatch', () => ff.store.work.get('w1')?.status === 'active');
  assert.equal(ff.agents.autoDispatch.stats().liveStarted, 1);
  assert.equal(ff.heard(ff.dispatcher().info.id, '[work request] w1').length, 0);

  // Project 2 (Wingman cell): clean agent-slot request queues deterministically (no machine attached) and preserves [dispatch]
  const wmBen = wingman.chat(BEN).info;
  await wingman.call(wmBen, 'request_work', {
    title: 'Add retry backoff to Wingman webhook',
    brief: 'Add exponential backoff to webhook delivery in bryding/wingman.',
    repo: 'bryding/wingman',
  });
  await until('Wingman w1 queued by auto-dispatch', () => wingman.store.work.get('w1')?.status === 'queued');
  assert.equal(wingman.agents.autoDispatch.stats().liveQueued, 1);
  assert.equal(wingman.heard(wingman.dispatcher().info.id, '[work request] w1').length, 0);
  await until('Wingman requester orchestrator gets [dispatch]', () => wingman.heard(wmBen.id, '[dispatch] w1').length >= 1);

  // Project 2 (Wingman cell): judgement case still wakes Wingman's dispatcher
  await wingman.call(wmBen, 'request_work', {
    title: 'Roll out webhook v2 (after w1 merges)',
    brief: 'Once w1 merges, enable webhook v2.',
    repo: 'bryding/wingman',
  });
  await until('Wingman dispatcher woken for gated w2', () => wingman.heard(wingman.dispatcher().info.id, '[work request] w2').length === 1);
  assert.equal(wingman.agents.autoDispatch.stats().liveDeferred, 1);
});

test('integration: unblocked fresh request auto-dispatches in live mode without waking dispatcher', async (t) => {
  const k = await setupOnMachine(t, { autoDispatch: 'live' });
  const ben = k.chat(BEN).info;
  // Block w1 on a PR gate before it has any worker
  await k.call(ben, 'request_work', {
    title: 'Follow-up after PR 4727',
    brief: 'Once PR #4727 merges, clean up the old asset path.',
  });
  await until('dispatcher wakes for gated w1', () => k.heard(k.dispatcher().info.id, '[work request] w1').length === 1);
  await k.call(k.dispatcher().info, 'decide_work', {
    id: 'w1',
    action: 'block',
    note: 'Waiting on PR #4727',
    blocker: { kind: 'pr', ref: 'Final-Factory/FinalFactory#4727', what: 'PR #4727 to merge' },
  });
  assert.equal(k.store.work.get('w1')?.status, 'blocked');

  // Remove the gate phrase from title/brief (simulating a request blocked externally without a textual gate phrase)
  const w1 = k.store.work.get('w1')!;
  w1.title = 'Clean up old asset path';
  w1.brief = 'Remove the deprecated duplicate asset loader.';
  k.store.putWork(w1);

  const beforeMsgs = k.heard(k.dispatcher().info.id, 'is unblocked').length;
  k.o.unblock('w1', 'Final-Factory/FinalFactory#4727 merged');
  await until('w1 started by auto-dispatch on unblock', () => k.store.work.get('w1')?.status === 'active');
  assert.equal(k.agents.autoDispatch.stats().liveStarted, 1);
  assert.equal(k.heard(k.dispatcher().info.id, 'is unblocked').length, beforeMsgs);
});

test('integration (w11860): live auto-dispatch routes Small: and worktree-salvage requests to Small tasks model list, and regular requests to Workers list', async (t) => {
  const k = await setupOnMachine(t, { autoDispatch: 'live' });
  const ben = k.chat(BEN).info;
  // Configure distinct Workers (opus) vs Small tasks (sonnet) lists for BEN
  k.store.settings.modelLists = {
    [BEN.userId]: {
      worker: { primary: ['opus'], fallback: [] },
      small: { primary: ['sonnet'], fallback: [] },
    },
  };

  // 1. Small:-prefixed request -> Small tasks model list (sonnet)
  await k.call(ben, 'request_work', {
    title: 'Small: tighten tool descriptions in server/agents.ts',
    brief: 'Trim redundant wording in ask_person and list_work descriptions.',
    needs: 'agent',
  });
  await until('w1 started by auto-dispatch', () => k.store.work.get('w1')?.status === 'active');
  const w1 = k.store.work.get('w1')!;
  const s1 = k.store.sessions.get(w1.sessionIds[0]!)!;
  assert.equal(s1.modelList, 'small');
  assert.equal(s1.model, 'sonnet');
  assert.ok(w1.log.some((l) => l.includes('small:') && l.includes('Small tasks list')), `expected small: in w1 log, got: ${w1.log.join(' | ')}`);

  // 2. Routine worktree-salvage request (via fileFolderSave) -> Small tasks model list (sonnet)
  const salvage = k.o.fileFolderSave({
    title: 'Save or drop the work left in pc/agent9 (from w800: Security fence audit)',
    brief: 'Inspect uncommitted files left in pc/agent9 and push or drop them.',
    machine: 'pc',
    folder: 'agent9',
    mark: 'deadbeef01',
    session: 'old00001',
    from: undefined,
    requestedBy: BEN,
    untrusted: false,
  });
  await until('salvage started by auto-dispatch', () => k.store.work.get(salvage.id)?.status === 'active');
  const w2 = k.store.work.get(salvage.id)!;
  const s2 = k.store.sessions.get(w2.sessionIds[0]!)!;
  assert.equal(s2.modelList, 'small');
  assert.equal(s2.model, 'sonnet');
  assert.ok(w2.log.some((l) => l.includes('small: routine worktree-salvage job') && l.includes('Small tasks list')), `expected salvage small: in w2 log, got: ${w2.log.join(' | ')}`);

  // 3. Regular non-small request -> regular Workers model list (opus)
  await k.call(ben, 'request_work', {
    title: 'Harden security fence for daemon reads',
    brief: 'Audit and strengthen path checks in server/daemonReads.ts.',
    needs: 'agent',
  });
  await until('w3 started by auto-dispatch', () => k.store.work.get('w3')?.status === 'active');
  const w3 = k.store.work.get('w3')!;
  const s3 = k.store.sessions.get(w3.sessionIds[0]!)!;
  assert.equal(s3.modelList, undefined);
  assert.equal(s3.model, 'opus');
  assert.ok(!w3.log.some((l) => l.includes('Small tasks list')), `expected regular Workers list in w3 log, got: ${w3.log.join(' | ')}`);
  assert.equal(k.agents.autoDispatch.stats().liveStarted, 3);
});
