// w10222: finished workers leave requests stalled:
// 1. "wNNN: DONE" (reversed order) was not read by doneIdsIn, passed in silence without validation/refusal,
//    and was misread as "more is coming" by afterMergeReason.
// 2. Dropping a handed-up follow-up while its worker was mid-turn never notified the worker (unlike filing, w6397).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterMergeReason, doneIdsIn } from './ledgerRules.ts';
import { BEN, firstTurn, setupOnMachine, until } from './orchestratorsTestKit.ts';

test('w10222: doneIdsIn accepts both DONE: wNNN and wNNN: DONE, and ignores quoted or negated DONE', () => {
  // Real final lines from w10169, w10160, w10142, and w10183.
  assert.deepEqual(doneIdsIn('Merged ffu#3013.\n\nw10169: DONE\nLearned: nothing new'), ['w10169']);
  assert.deepEqual(doneIdsIn('Merged ffu#3031.\n\nw10160: DONE\nLearned: nothing new'), ['w10160']);
  assert.deepEqual(doneIdsIn('Merged ffu#3018.\n\nDONE: w10142\nLearned: nothing new'), ['w10142']);
  assert.deepEqual(doneIdsIn('PR #4897 merged.\n\nw10183: DONE'), ['w10183']);

  // Both orders together and markdown/punctuation variants.
  assert.deepEqual(
    doneIdsIn('**w10169: DONE**\n- `w10160: DONE`\nw10183 — DONE: merged\nDONE: w10142. PR merged.'),
    ['w10142', 'w10169', 'w10160', 'w10183'],
  );

  // Quoted DONE must not be treated as DONE.
  assert.deepEqual(
    doneIdsIn([
      '"w10169: DONE"',
      "'DONE: w10142'",
      '“w10160: DONE”',
      '> "w10169: DONE"',
      'The worker wrote "w10169: DONE" at 17:30Z.',
      'Last line was "DONE: w10142".',
      '```',
      'w10169: DONE',
      'DONE: w10142',
      '```',
    ].join('\n')),
    [],
    'quoted text and code fences must not be read as DONE',
  );

  // Negated DONE must not be treated as DONE.
  assert.deepEqual(
    doneIdsIn([
      'NOT DONE: w10142',
      'w10169: not DONE',
      'w10160: NOT DONE yet',
      'w10169 is not DONE',
      'w10169: DONE?',
      'DONE: w10142 (not yet)',
      'w10169: DONE — not done yet',
    ].join('\n')),
    [],
    'negated or questioned DONE must not be read as DONE',
  );
});

test('w10222: afterMergeReason does not misread a report ending in wNNN: DONE as "more is coming" (w10183)', () => {
  const base = { id: 'w10183', title: '45-day FFBox sweep', brief: 'Finish the sweep and merge the remaining pre-1.0 fix.' };
  const w10183Report =
    'Completed the 45-day FFBox crash, desync, and hang sweep across FF1 master, FF1 pre-1.0, and FFU. ' +
    'Filed follow-up w10210 for the remaining broken-pipe panic; nothing else left here. ' +
    'PR #4897 (929b0dba40, pre-1.0 Tesla arc census port) merged and its remote branch deleted.\n\nw10183: DONE';
  assert.equal(afterMergeReason(base, [w10183Report]), undefined, 'report ending in w10183: DONE is not "more is coming"');

  const stillOpenReport = 'PR #4897 merged, follow-up pending.\n\nw10183: still open: waiting on follow-up w10210';
  assert.match(afterMergeReason(base, [stillOpenReport]) ?? '', /more is coming/);
});

async function workerOn(t: Parameters<typeof setupOnMachine>[0], title = 'Fix it', brief = 'Make it work.', sandboxes?: string[]) {
  const env = await setupOnMachine(t, {}, sandboxes ? { sandboxes } : {});
  const { store, machines, agents, dispatcher, chat, call } = env;
  const ben = chat(BEN).info;
  await call(ben, 'request_work', { title, brief });
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: `w1: ${title}`, work_id: 'w1' });
  assert.equal(started.isError, false, started.text);
  const id = /Started agent (\w+)/.exec(started.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  return { ...env, ben, id, info, machines, agents, w: () => store.work.get('w1')! };
}

test('w10222: both DONE orders close on valid report, and reversed wNNN: DONE runs all validation checks and sends refusal', async (t) => {
  await t.test('reversed wNNN: DONE closes when valid', async (tt) => {
    const { o, info, w } = await workerOn(tt, 'FFU Steamworks', 'Wire Steamworks.');
    o.workerTurnEnded(info, 'Merged ffu#3013 on green CI.\n\nw1: DONE\nLearned: nothing new');
    assert.equal(w().status, 'done');
  });

  await t.test('refused wNNN: DONE (missing Learned:) sends refusal reason to worker', async (tt) => {
    const { o, info, heard, w } = await workerOn(tt, 'FFU Defense Platforms', 'Implement defense platforms.');
    o.workerTurnEnded(info, 'Merged ffu#3031 on green CI.\n\nw1: DONE');
    assert.equal(w().status, 'active', 'request stays open without Learned:');
    assert.ok(w().log.some((l) => /said DONE, refused:.*Learned:/i.test(l)), w().log.join('\n'));
    await until('worker receives DONE refusal', () => heard(info.id, '[ledger] Your DONE was not accepted').length >= 1);
    assert.match(heard(info.id, '[ledger] Your DONE was not accepted').at(-1)!.text, /w1:.*Learned:/);
  });

  await t.test('refused wNNN: DONE (unfiled handed-up follow-up) sends refusal reason to worker', async (tt) => {
    const { o, store, machines, info, heard, w } = await workerOn(tt, 'FFU Defense Platforms', 'Implement defense platforms.');
    await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({
      items: [{ title: 'Verify in real FFU client', brief: 'Run real client check.' }],
    });
    o.workerTurnEnded(info, 'Merged ffu#3031.\n\nw1: DONE\nLearned: nothing new');
    assert.equal(w().status, 'active', 'request stays open with unfiled follow-up');
    assert.ok(w().log.some((l) => /said DONE, refused:.*follow-up/i.test(l)), w().log.join('\n'));
    await until('worker receives follow-up refusal', () => heard(info.id, '[ledger] Your DONE was not accepted').length >= 1);
    assert.match(heard(info.id, '[ledger] Your DONE was not accepted').at(-1)!.text, /follow-up/);
  });

  await t.test('refused wNNN: DONE (report owed) sends refusal reason to worker', async (tt) => {
    const { o, info, heard, w } = await workerOn(tt, 'Analyze perf', 'Write a report.');
    w().report = { kind: 'analysis', by: 'Ben', at: new Date().toISOString(), asked: true };
    o.workerTurnEnded(info, 'Finished analysis.\n\nw1: DONE\nLearned: nothing new');
    assert.equal(w().status, 'active', 'request stays open when report is owed');
    assert.ok(w().log.some((l) => /said DONE, refused:.*file_report/i.test(l)), w().log.join('\n'));
    await until('worker receives report-owed refusal', () => heard(info.id, '[ledger] Your DONE was not accepted').length >= 1);
    assert.match(heard(info.id, '[ledger] Your DONE was not accepted').at(-1)!.text, /file_report/);
  });

  await t.test('malformed DONE-like last line sends rejection reason instead of passing in silence', async (tt) => {
    const { o, info, heard, w } = await workerOn(tt, 'Fix it', 'Make it work.');
    o.workerTurnEnded(info, 'Merged PR #12.\n\nw1 DONE');
    assert.equal(w().status, 'active');
    await until('worker receives malformed DONE refusal', () => heard(info.id, '[ledger] Your DONE was not accepted').length >= 1);
    assert.match(heard(info.id, '[ledger] Your DONE was not accepted').at(-1)!.text, /DONE: w1.*w1: DONE/);
  });

  await t.test('quoted or negated DONE does not close and does not trigger DONE refusal', async (tt) => {
    const { o, info, heard, w } = await workerOn(tt, 'Fix it', 'Make it work.');
    o.workerTurnEnded(info, 'Still investigating.\n\nw1: not DONE');
    assert.equal(w().status, 'active');
    assert.equal(heard(info.id, '[ledger] Your DONE was not accepted').length, 0);
  });
});

test('w10222: dropped follow-up notifies worker mid-turn, resumes when stopped waiting, and never resumes a finished request', async (t) => {
  await t.test('drop while worker is mid-turn notifies it with drop and reason (w10186)', async (tt) => {
    const { store, machines, agents, ben, call, id, info, sessions, w } = await workerOn(tt, 'Wire minimap_fps', 'Throttle minimap redraws.');
    await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({
      items: [{ title: 'Fix flaky flying station test', brief: 'Fix the flaky test.' }],
    });
    info.status = 'running';
    const reason = 'Already covered: open request w10207 is fixing this same test at frantic priority.';
    const dropped = await call(ben, 'file_follow_ups', { request: 'w1', drop: true, reason });
    assert.equal(dropped.isError, false, dropped.text);

    const note = agents.waker.pending(id)?.note ?? '';
    assert.match(note, /^\[follow-up dropped\] w1:/, 'mid-turn worker receives [follow-up dropped] wake');
    assert.match(note, /w10207/, 'wake includes the drop reason');
    assert.ok(w().log.some((l) => l.includes(`worker ${id}, mid-turn, is told its follow-up was dropped`)), w().log.join('\n'));

    // If the worker says DONE after being told mid-turn, the pending [follow-up dropped] wake is cancelled.
    sessions.events.emit('turnEnd', sessions.get(id), 'Resolved it.\n\nw1: DONE\nLearned: nothing new');
    await until('DONE closes w1', () => w().status === 'done');
    assert.equal(agents.waker.pending(id), undefined, 'pending [follow-up dropped] wake is cancelled after DONE');
  });

  await t.test('drop after worker turn ended still open/waiting resumes it with reason (w10186)', async (tt) => {
    const { store, machines, agents, ben, call, id, info, w } = await workerOn(tt, 'Wire minimap_fps', 'Throttle minimap redraws.');
    await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({
      items: [{ title: 'Fix flaky flying station test', brief: 'Fix the flaky test.' }],
    });
    const at = new Date(Date.now() - 60_000).toISOString();
    Object.assign(info, {
      status: 'stopped',
      lastResult: 'Handed up the flaky test.\n\nw1: still open: blocked on the follow-up I handed up',
      lastResultAt: at,
      lastActivityAt: at,
    });
    const reason = 'Already covered: open request w10207 is fixing this same test.';
    const dropped = await call(ben, 'file_follow_ups', { request: 'w1', drop: true, reason });
    assert.equal(dropped.isError, false, dropped.text);

    const note = agents.waker.pending(id)?.note ?? '';
    assert.match(note, /^\[follow-up dropped\] w1:/);
    assert.match(note, /w10207/);
  });

  await t.test('drop on a finished request does not resume the worker (mid-turn or stopped)', async (tt) => {
    const { store, machines, agents, ben, call, id, info, w } = await workerOn(tt, 'Wire minimap_fps', 'Throttle minimap redraws.');
    await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({
      items: [{ title: 'Fix flaky flying station test', brief: 'Fix the flaky test.' }],
    });
    w().status = 'done';
    info.status = 'running';
    const dropped = await call(ben, 'file_follow_ups', { request: 'w1', drop: true, reason: 'Already covered by w10207.' });
    assert.equal(dropped.isError, false, dropped.text);
    assert.equal(agents.waker.pending(id), undefined, 'finished request never wakes mid-turn worker');
  });
});

test('w10222: replaced or failed earlier worker stops counting as "still on it" once its replacement says DONE (w10187, w9203)', async (t) => {
  async function withReplacement(tt: Parameters<typeof setupOnMachine>[0]) {
    const env = await workerOn(tt, 'FFU name tag settings', 'Wire player_names and own_name.', ['alpha', 'beta']);
    const { store, dispatcher, call, id: oldId, info: oldInfo } = env;
    // Older worker ends turn with a still-open line (w10187's 148f310f on beast/agent8).
    const earlier = new Date(Date.now() - 60_000).toISOString();
    Object.assign(oldInfo, {
      status: 'stopped',
      lastResult: 'All 4 FFU slots on beast are held.\n\nw1: still open: waiting for a free ffu-slot (or move to a computer with a free ffu-slot) to implement, test, and open the PR.',
      lastResultAt: earlier,
      lastActivityAt: earlier,
    });
    // Ensure distinct link timestamp for the replacement worker.
    await new Promise((res) => setTimeout(res, 15));
    const started = await call(dispatcher().info, 'start_agent', {
      sandbox: 'pc/beta',
      prompt: 'Continue w1 on a free slot',
      title: 'w1: FFU name tag settings',
      work_id: 'w1',
      override_duplicate: 'Previous worker stopped waiting for a free ffu-slot',
    });
    assert.equal(started.isError, false, started.text);
    const newId = /Started agent (\w+)/.exec(started.text)![1];
    const newInfo = store.sessions.get(newId)!;
    await firstTurn(newInfo);
    return { ...env, oldId, oldInfo, newId, newInfo };
  }

  await t.test('failed earlier worker (status=error, "no sandbox agent8") does not hold request open after replacement DONE', async (tt) => {
    const { o, oldId, oldInfo, newInfo, w } = await withReplacement(tt);
    Object.assign(oldInfo, { status: 'error', statusDetail: 'On beast: no sandbox "agent8" on this machine' });
    o.workerTurnEnded(newInfo, 'Merged ffu#3033 on green CI.\n\nDONE: w1\nLearned: nothing new');
    assert.equal(w().status, 'done', w().log.join('\n'));
    assert.ok(!w().sessionIds.includes(oldId), 'failed earlier worker removed from sessionIds');
    assert.ok(w().movedOff?.[oldId], 'failed earlier worker recorded in movedOff');
    assert.doesNotMatch(w().log.join('\n'), new RegExp(`still on it: ${oldId}`));
  });

  await t.test('stopped earlier worker whose light folder was released (placeReleased) is taken off and its stray wake cancelled on replacement DONE', async (tt) => {
    const { o, agents, oldId, oldInfo, newInfo, w } = await withReplacement(tt);
    oldInfo.placeReleased = { at: new Date().toISOString(), sandbox: 'alpha', branch: '', why: 'its work is over and its light agent folder was deleted (w5924)' };
    agents.waker.schedule(oldId, 10, 'Retry ffu-slot take for w1');
    o.workerTurnEnded(newInfo, 'Merged ffu#3033 on green CI.\n\nDONE: w1\nLearned: nothing new');
    assert.equal(w().status, 'done', w().log.join('\n'));
    assert.ok(!w().sessionIds.includes(oldId));
    assert.equal(agents.waker.pending(oldId), undefined, 'stray check-in on replaced worker is cancelled');
  });

  await t.test('stopped earlier worker with nothing to wake it (stale still-open report, w10187 after restart / w9203) closes on replacement DONE', async (tt) => {
    const { o, oldId, newInfo, w } = await withReplacement(tt);
    o.workerTurnEnded(newInfo, 'Merged ffu#3033 on green CI.\n\nDONE: w1\nLearned: nothing new');
    assert.equal(w().status, 'done', w().log.join('\n'));
    assert.ok(!w().sessionIds.includes(oldId));
    assert.ok(w().movedOff?.[oldId]);
  });

  await t.test('already-stuck request with replacement DONE recorded closes on recheckDone (w9203 recovery)', async (tt) => {
    const { o, store, oldId, newId, w } = await withReplacement(tt);
    const cur = w();
    cur.done = { [newId]: { at: new Date().toISOString(), report: 'Verified live picks.', text: 'Verified live picks.\n\nDONE: w1\nLearned: nothing new' } };
    store.putWork(cur);
    assert.equal(o.recheckDone('w1', 'ledger sweep'), true);
    assert.equal(w().status, 'done', w().log.join('\n'));
    assert.ok(!w().sessionIds.includes(oldId));
  });

  await t.test('guards: live co-worker, stopped co-worker with active check-in, or waitingOn still holds request open', async (tt) => {
    // Active check-in on non-released, non-errored stopped worker keeps it open.
    const { o, agents, oldId, oldInfo, newInfo, w } = await withReplacement(tt);
    agents.waker.schedule(oldId, 10, 'Check soak test');
    o.workerTurnEnded(newInfo, 'My part is in.\n\nDONE: w1\nLearned: nothing new');
    assert.equal(w().status, 'active', 'stopped co-worker with active check-in still holds request');
    assert.match(w().log.join('\n'), new RegExp(`still on it: ${oldId}`));

    // Waiting on a person keeps it open even without a wake.
    agents.waker.cancel(oldId);
    oldInfo.waitingOn = { who: 'Ben', what: 'approve the layout', at: new Date().toISOString(), request: 'w1' };
    assert.equal(o.recheckDone('w1', 'recheck'), false, 'worker waiting on a person still holds request');
    assert.equal(w().status, 'active');

    // Live co-worker keeps it open.
    oldInfo.waitingOn = undefined;
    oldInfo.status = 'idle';
    assert.equal(o.recheckDone('w1', 'recheck'), false, 'live co-worker still holds request');
    assert.equal(w().status, 'active');
  });

  await t.test('guard: newer worker failing does NOT get dropped by an older worker DONE', async (tt) => {
    const { o, oldInfo, newId, newInfo, w } = await withReplacement(tt);
    oldInfo.status = 'idle';
    Object.assign(newInfo, {
      status: 'error',
      statusDetail: 'spawn failed',
      lastResult: 'w1: still open: failed to run tests',
    });
    o.workerTurnEnded(oldInfo, 'My earlier part is done.\n\nDONE: w1\nLearned: nothing new');
    assert.equal(w().status, 'active', 'older worker DONE must not drop a newer failed worker');
    assert.ok(w().sessionIds.includes(newId));
  });
});
