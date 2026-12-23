// w9032: stale, misassigned and duplicate cards on the Dispatcher's Waiting view (lothsahn, 2026-12-12). Cause 2 here:
// update_work question_for was refused on w8829 while it was active and its Waiting on input came from unfiled hand-ups
// ("is active: question_for hands on a question it waits on (new, question or stalled)").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BEN, LOTH, firstTurn, setupOnMachine } from './orchestratorsTestKit.ts';
import { onYou, orchestratorAsks, ownerAnswersFor, tabsWithWaiting, waitingTotals } from '../shared/waiting.ts';
import { canonicalPerson } from '../shared/workState.ts';

async function started(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { store, dispatcher, chat, call } = env;
  const ben = chat(BEN).info;
  await call(ben, 'request_work', { title: 'Story cinematics', brief: 'Make the cinematics.' });
  const s = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'w1: cinematics', work_id: 'w1' });
  assert.equal(s.isError, false, s.text);
  const id = /Started agent (\w+)/.exec(s.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  return { ...env, ben, id, info, w: () => store.work.get('w1')! };
}

test('w9032: question_for hands an active request\'s unfiled hand-ups to another person: its card and Waiting on input are theirs, and they may file them', async (t) => {
  const { store, machines, agents, chat, call, ben, info, w } = await started(t);
  await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({ items: [{ title: 'Stage 2', brief: 'Do stage 2.' }] });
  w().status = 'active';
  const r = await call(ben, 'update_work', { id: 'w1', question_for: 'Lothsahn', note: 'Loth owns the cinematics' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /wait on Lothsahn now/);
  assert.equal(w().status, 'active', 'its status is left as it was');
  assert.equal(w().handedUp!.for!.userId, 'lothsahn');
  assert.ok(w().handedUp!.card, 'a card at once, not 12 h after the hand-up');
  const live = agents.workLive().get('w1')!;
  assert.deepEqual([live.state, live.waitsOn], ['waiting', ['Lothsahn']], live.why);
  // Lothsahn's orchestrator files it.
  const f = await call(chat(LOTH).info, 'file_follow_ups', { request: 'w1' });
  assert.equal(f.isError, false, f.text);
  assert.equal(w().handedUp!.filed.length, 1);
});

test('w9032: question_for hands on a running request\'s derived person-wait (its worker\'s report) without changing its status', async (t) => {
  const { agents, call, ben, info, w } = await started(t);
  const at = new Date().toISOString();
  Object.assign(info, { status: 'idle', lastResult: 'Two layouts are ready.\n\nw1: still open: waiting on Ben to pick a layout', lastResultAt: at, lastActivityAt: at });
  w().status = 'active';
  const before = agents.workLive().get('w1')!;
  assert.deepEqual([before.state, before.waitsOn], ['waiting', ['Ben']], before.why);
  const r = await call(ben, 'update_work', { id: 'w1', question_for: 'Lothsahn' });
  assert.equal(r.isError, false, r.text);
  assert.equal(w().status, 'active');
  assert.deepEqual(w().question?.for?.map((p) => p.userId), ['lothsahn']);
  const after = agents.workLive().get('w1')!;
  assert.deepEqual([after.state, after.waitsOn], ['waiting', ['Lothsahn']], after.why);
});

test('w9032: question_for is still refused on a running request that waits on nobody', async (t) => {
  const { call, ben, info, w } = await started(t);
  info.status = 'running';
  w().status = 'active';
  const r = await call(ben, 'update_work', { id: 'w1', question_for: 'Lothsahn', note: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.text, /question_for hands on a question it waits on/);
});

// ---- Cause 3: a hand-up card and its person's orchestrator's question about it are one card (w8954, w8638) ----

const benView = { userId: 'ben', displayName: 'Ben', reviewer: false, role: 'owner' };

async function carded(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await started(t);
  const { store, machines, info, w, call, ben } = env;
  await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({ items: [{ title: 'Rocket plume stage 2', brief: 'Do stage 2.' }, { title: 'Rocket plume stage 3', brief: 'Do stage 3.' }] });
  w().handedUp!.card = new Date().toISOString();
  // As the transcript records an ask_person card (orchestratorsTestKit relayAsCard).
  store.onEvent = (sid, e) => env.o.observeAsk(sid, e);
  store.append(ben.id, { kind: 'tool_use', toolUseId: 'a1', name: 'mcp__sandboxes__ask_person', input: { question: 'File the two rocket plume follow-ups of w1 now?', options: [{ label: 'Yes, file both now', description: '', recommended: true }, { label: 'Drop them both', description: '' }], request: 'w1' } });
  store.append(ben.id, { kind: 'tool_result', toolUseId: 'a1', isError: false, text: 'Shown' });
  assert.equal(ben.openAsks?.length, 1);
  const view = () => onYou({ sessions: [...store.sessions.values()], work: [...store.work.values()], live: env.agents.workLive(), me: benView, orchestratorId: ben.id });
  return { ...env, view };
}

test('w9032: a hand-up card beside its orchestrator\'s open question about the same request is one card, and closing the question closes the card', async (t) => {
  const { o, call, ben, w, view } = await carded(t);
  const v = view();
  assert.deepEqual(v.items.map((i) => i.kind), ['ask'], 'one card: the question');
  assert.equal(waitingTotals(v.queue.filter((i) => i.mine), orchestratorAsks([...[ben]], [w()], benView)).total, 1);
  // The question closed (or answered): the card goes too, and comes back only 12 h later if still unfiled.
  const seq = ben.openAsks![0].seq;
  const c = await call(ben, 'close_question', { seq, why: 'Ben will decide tomorrow' });
  assert.equal(c.isError, false, c.text);
  assert.equal(w().handedUp!.card, undefined);
  assert.ok(w().handedUp!.cardDeferredAt);
  assert.deepEqual(view().items, [], 'nothing left on the tab');
  assert.equal(o.handUpStep(w()), undefined, 'not a card again at once');
  w().handedUp!.cardDeferredAt = new Date(Date.now() - 13 * 3_600_000).toISOString();
  w().handedUp!.at = new Date(Date.now() - 20 * 3_600_000).toISOString();
  w().handedUp!.remindedAt = w().handedUp!.at;
  assert.equal(o.handUpStep(w()), 'card');
});

test('w9032: filing the hand-up closes its orchestrator\'s open question about it, so neither card stays', async (t) => {
  const { call, ben, w, view } = await carded(t);
  const f = await call(ben, 'file_follow_ups', { request: 'w1' });
  assert.equal(f.isError, false, f.text);
  assert.equal(w().handedUp!.filed.length, 2);
  assert.equal(ben.openAsks?.length ?? 0, 0, 'the question about the follow-ups is closed');
  assert.deepEqual(view().items.filter((i) => i.kind !== 'permission'), []);
});

// ---- Names: one spelling per person in every count and filter (lothsahn: "the dispatcher panel says 4 are waiting on Ben,
// and the ledger list shows 5 waiting on input for Ben"; w7922 waited on "Ben", w3018 and three more on "ben") ----

test('w9032: canonicalPerson writes a person one way, whatever case a worker or a standing agent used', () => {
  const people = [{ userId: 'ben', displayName: 'Ben' }, { userId: 'lothsahn', displayName: 'Lothsahn' }];
  const lower = [{ userId: 'ben', displayName: 'ben' }];
  assert.equal(canonicalPerson('ben', people), 'Ben');
  assert.equal(canonicalPerson('BEN', people, lower), 'Ben');
  assert.equal(canonicalPerson('LothSahn', people), 'Lothsahn');
  assert.equal(canonicalPerson('ben', undefined, lower), 'Ben', 'with no people list, a requester recorded lowercase is still a display name');
  assert.equal(canonicalPerson('Ben', undefined, lower), 'Ben');
  assert.equal(canonicalPerson('a reviewer', people), 'a reviewer');
  assert.equal(canonicalPerson('Reteoteigam', people), 'Reteoteigam');
});

for (const said of ['Ben', 'ben']) {
  test(`w9032: a request a standing agent filed for "ben" whose worker waits on "${said}" waits on Ben in the live state, the Waiting tab, its count and list_work`, async (t) => {
    const { agents, store, call, ben, info, w } = await started(t);
    const lower = { userId: 'ben', displayName: 'ben' };
    Object.assign(w(), { requestedBy: lower, requesters: [lower], status: 'active' });
    const at = new Date().toISOString();
    Object.assign(info, { status: 'idle', lastResult: `Two layouts are ready.\n\nw1: still open: waiting on ${said} to pick a layout`, lastResultAt: at, lastActivityAt: at });
    const live = agents.workLive().get('w1')!;
    assert.deepEqual([live.state, live.waitsOn], ['waiting', ['Ben']], live.why);
    const v = onYou({ sessions: [...store.sessions.values()], work: [...store.work.values()], live: agents.workLive(), me: benView, orchestratorId: ben.id });
    assert.equal(v.items.length, 1, 'on Ben: the count the tab badge, /api/projects and the panel read');
    assert.equal(v.others.length, 0);
    const l = await call(ben, 'list_work', { state: 'waiting' });
    assert.match(l.text, /w1\b/);
    assert.match(l.text, /Waiting on input on Ben\b/);
    assert.match(l.text, /Who acts: Ben\b/);
  });
}

test('w9032: ownerAnswersFor groups a request asked of "ben" under the owner Ben, so the Waiting tab shows one group per owner', () => {
  const owners = [{ userId: 'ben', displayName: 'Ben' }, { userId: 'lothsahn', displayName: 'Lothsahn' }];
  const lower = { userId: 'ben', displayName: 'ben' };
  const w = { status: 'active', question: { text: 'Which layout?', at: '2026-12-12T08:00:00Z' }, requesters: [lower], requestedBy: lower } as unknown as Parameters<typeof ownerAnswersFor>[0];
  const r = ownerAnswersFor(w, { waitsOn: ['Ben'] }, { userId: 'lothsahn', role: 'owner' }, owners);
  assert.deepEqual(r, ['Ben']);
});

test('w9032: the shown project\'s tab badge takes its page\'s live count at once (lothsahn: "The tab just went to zero", a poll late)', () => {
  const tabs = [{ id: 'final-factory', path: '/', waiting: 2 }, { id: 'ffu', path: '/p/ffu/', waiting: 3 }];
  assert.deepEqual(tabsWithWaiting(tabs, '', 0)?.map((t) => t.waiting), [0, 3], 'the hub\'s own project');
  assert.deepEqual(tabsWithWaiting(tabs, '/p/ffu', 1)?.map((t) => t.waiting), [2, 1]);
  assert.equal(tabsWithWaiting(tabs, '/p/ffu', 3), undefined, 'no change, no new tab bar');
  assert.equal(tabsWithWaiting(tabs, '/p/gone', 1), undefined);
  assert.equal(tabsWithWaiting(undefined, '', 1), undefined);
});
