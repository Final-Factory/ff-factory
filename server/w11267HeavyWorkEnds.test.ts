// w11267, part two: noNewHeavyWork ends by itself, hands out no new build slot, and an owner lets one request through.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WorkItem } from '../shared/types.ts';
import { heavyBarredOn } from '../shared/capacity.ts';
import { heavyWorkLine, workSettingOf } from '../shared/workSettings.ts';
import { heavyBarReader, writeHeavyBar } from '../machine/heavyBar.ts';
import { HeavyWorkOff, ffuSlotMain, readSlotState, takeSlot } from '../machine/ffuSlots.ts';
import { assess, type Place, type SlotRequest } from '../machine/unitySlots.ts';
import { capacityOf } from './computerCapacity.ts';
import { answerMessage } from '../shared/questionCard.ts';
import { heavyEndOf } from './heavyWork.ts';
import { slotWaitsOf } from './ffuSlotWait.ts';
import { moveDecision, type MoveFacts } from './resumeMove.ts';
import type { Computer } from './placement.ts';
import { NOW, at, own, world } from './ffuSlotsTestKit.ts';
import { LOTH, OWNERS, agentsRoom, putRequests, setupOnMachine, until } from './orchestratorsTestKit.ts';

const AT = '2026-12-24T12:00:00Z';
const T = Date.parse(AT);
const FFU = 'Final-Factory/ffu';

test('w11267: the setting ends at its time or when its request closes, follows a merge, and a reopen does not bring it back', () => {
  const ledger = new Map<string, Partial<WorkItem>>([['w1', { id: 'w1', status: 'active' }], ['w2', { id: 'w2', status: 'done' }], ['w3', { id: 'w3', status: 'cancelled', mergedInto: 'w1' }], ['w4', { id: 'w4', status: 'cancelled', mergedInto: 'w2' }], ['w5', { id: 'w5', status: 'active', reopenedAt: '2026-12-24T13:00:00Z' }], ['w6', { id: 'w6', status: 'active', reopenedAt: '2026-12-24T11:00:00Z' }], ['w7', { id: 'w7', status: 'stalled' }], ['w8', { id: 'w8', status: 'cancelled', mergedInto: 'w5' }]]);
  const end = (o: { until?: string; untilRequest?: string }, now = T + 1000) => heavyEndOf({ at: AT, ...o }, (id) => ledger.get(id) as WorkItem, now);
  for (const id of ['w1', 'w3', 'w6', 'w7']) assert.equal(end({ untilRequest: id }), undefined, id);
  assert.match(end({ untilRequest: 'w2' }) ?? '', /^w2 closed$/);
  assert.match(end({ untilRequest: 'w4' }) ?? '', /w2 \(w4 was merged into it\) closed/);
  assert.match(end({ untilRequest: 'w5' }) ?? '', /open again since/);
  assert.equal(end({ untilRequest: 'w8' }), undefined, 'merged into one that was itself reopened before the merge');
  assert.match(end({ untilRequest: 'w9' }) ?? '', /not in the ledger/);
  assert.equal(end({ until: '2026-12-24T12:05:00.000Z', untilRequest: 'w1' }), undefined);
  assert.match(end({ until: '2026-12-24T12:05:00.000Z', untilRequest: 'w1' }, T + 300_000) ?? '', /its time came/);
  assert.equal(end({}), undefined, 'an entry from part one holds until it is lifted');
});

async function env(t: Parameters<typeof setupOnMachine>[0]) {
  const e = await setupOnMachine(t, { autoDispatch: 'live', people: OWNERS }, { sandboxes: ['alpha', 'beta', 'gamma'] });
  agentsRoom(e.agents, ['pc']);
  putRequests(e.store, [
    { id: 'w2', status: 'new', needs: 'agent', repo: FFU, requestedBy: LOTH, requesters: [LOTH] },
    { id: 'w3', status: 'new', needs: 'game' },
    { id: 'w4', status: 'new', needs: 'agent', requestedBy: LOTH, requesters: [LOTH] },
  ]);
  let n = 0;
  e.machines.offersLight = () => true;
  e.machines.createLightFolder = (async () => e.store.machines.get('pc')!.sandboxes![n++]!) as unknown as typeof e.machines.createLightFolder;
  const disp = e.dispatcher().info;
  const loth = e.chat(LOTH);
  const set = (o: Record<string, unknown> = {}, by = disp) => e.call(by, 'machine_settings', { machine: 'pc', setting: 'noNewHeavyWork', value: 'on', why: 'test: lagging', work_id: 'w4', ...o });
  const auto = (id: string) => (e.agents as unknown as { assessAndRunAutoDispatch(w: WorkItem, trigger: string): Promise<string> }).assessAndRunAutoDispatch(e.store.work.get(id)!, 'capacity_freed');
  const workers = (id: string) => e.store.work.get(id)!.sessionIds?.length ?? 0;
  return { ...e, disp, loth, set, auto, workers };
}

test('w11267: it lifts itself when its request closes: queued work is looked at again and heavy work starts there', async (t) => {
  const e = await env(t);
  for (const [o, re] of [[{ until: '2020-01-01T00:00:00Z' }, /is past/], [{ until: '2999-01-01 10:00' }, /with its zone/], [{ until_request: 'w99' }, /no such request/]] as const) assert.match((await e.set(o)).text, re);
  assert.match((await e.call(e.disp, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value: 'on', why: 'x', until: '2999-01-01T00:00:00Z' })).text, /go with noNewHeavyWork only/);
  const on = await e.set();
  assert.equal(on.isError, false, on.text);
  assert.equal(e.store.machines.get('pc')!.workSettings!.noNewHeavyWork!.untilRequest, 'w4', "the dispatcher's default");
  assert.match(workSettingOf('pc', 'noNewHeavyWork') ?? '', /until w4 closes/);
  assert.match(heavyWorkLine(e.store.machines.get('pc'), Date.now()) ?? '', /^No new heavy work here \(until w4 closes\): test: lagging\. Set by the dispatcher/);
  e.agents.liftEndedSettings();
  assert.ok(e.store.machines.get('pc')!.workSettings, 'w4 is open: it stays');
  await e.auto('w2');
  assert.equal(e.workers('w2'), 0);
  const looked: string[] = [];
  const o = e.agents.orchestrators as unknown as { capacityMayHaveFreed(why: string): void };
  const real = o.capacityMayHaveFreed.bind(o);
  o.capacityMayHaveFreed = (why) => (looked.push(why), real(why));
  e.store.work.get('w4')!.status = 'done';
  assert.equal(workSettingOf('pc', 'noNewHeavyWork'), undefined, 'over at once, before any sweep');
  e.agents.liftEndedSettings();
  assert.equal(e.store.machines.get('pc')!.workSettings, undefined);
  assert.match(looked[0] ?? '', /pc's noNewHeavyWork lifted by itself: w4 closed/);
  e.store.work.get('w4')!.status = 'active';
  assert.equal(workSettingOf('pc', 'noNewHeavyWork'), undefined, 'a reopen does not bring it back');
  await e.auto('w2');
  await until('the FFU worker starts', () => e.workers('w2') === 1);
});

test("w11267: an owner's own yes lets one request's heavy work onto the computer, and no other", async (t) => {
  const e = await env(t);
  await e.set();
  const refused = await e.call(e.disp, 'start_agent', { machine: 'pc', prompt: 'Do it', title: 'link leg', work_id: 'w2' });
  assert.match(refused.text, /heavy_work_yes/);
  const yes = (words: string) => e.call(e.loth.info, 'update_work', { id: 'w2', heavy_work_yes: 'pc', words });
  assert.equal((await yes('Yes')).isError, true, 'words the owner never said');
  const ask = 'May w2 run its heavy work on pc?';
  await e.store.append(e.loth.info.id, { kind: 'user', text: answerMessage({ id: 'w2', title: 'ffu', needsYou: { question: ask, asks: [{ question: ask }] } } as unknown as WorkItem, 'Yes'), from: 'human', requestedBy: LOTH });
  const told: string[] = [];
  e.machines.pushBenchPrioritiesTo = (m) => void told.push(m);
  const r = await yes('Yes');
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(told, ['pc'], 'its daemon hears it at once');
  assert.equal(heavyBarredOn(e.store.work.get('w2')!, 'pc'), undefined);
  assert.ok(heavyBarredOn(e.store.work.get('w3')!, 'pc'));
  await e.auto('w3');
  assert.equal(e.workers('w3'), 0);
  await e.auto('w2');
  await until('the FFU worker starts', () => e.workers('w2') === 1);
  const id = e.store.work.get('w2')!.sessionIds![0]!;
  assert.equal(e.machines.benchPrioritiesMsg('pc', {}).heavyBar?.sessions.includes(id), false, 'it may take a build slot');
  assert.ok(told.length > 1, 'and hears of a worker as it is linked');
  // a second request of the same worker, with no yes of its own, does not take the yes away
  const w5 = { ...e.store.work.get('w4')!, id: 'w5', sessionIds: [id], heavyWorkYes: undefined } as WorkItem;
  e.store.putWork(w5);
  assert.equal(e.agents.ffuSlotTurn('pc', id).ready, false, 'not told that no slot is coming');
  assert.equal(e.machines.benchPrioritiesMsg('pc', {}).heavyBar?.sessions.includes(id), false);
  const wait = { ...w5, status: 'blocked', blocked: { kind: 'ffuslot', ref: 'pc', what: 'a slot', at: AT, by: `worker ${id}` } } as WorkItem;
  assert.equal(slotWaitsOf([wait, e.store.work.get('w2')!], T).length, 1, 'it keeps its place in line');
  assert.equal(slotWaitsOf([wait, e.store.work.get('w2')!], T)[0]!.paused, undefined, 'and may have a slot');
  assert.deepEqual(slotWaitsOf([wait], T).map((x) => x.paused), [true], 'control');
});

test('w11267: a worker there is offered no freed slot: it is woken and told how to carry on, and the daemon hears it is barred', async (t) => {
  const e = await env(t);
  await e.auto('w2');
  await until('the FFU worker starts', () => e.workers('w2') === 1);
  const id = e.store.work.get('w2')!.sessionIds![0]!;
  assert.equal(e.agents.ffuSlotTurn('pc', id).ready, false, 'control: off, not in line');
  assert.equal(e.machines.benchPrioritiesMsg('pc', {}).heavyBar, undefined);
  await e.set();
  delete e.store.machines.get('pc')!.workSettings!.noNewHeavyWork!.untilRequest; // w11596: with an end the line is kept instead
  const turn = e.agents.ffuSlotTurn('pc', id);
  assert.equal(turn.ready, true);
  assert.match(turn.why, /^no slot is coming: pc takes no new heavy work.*let CI build and test it/);
  const w = { ...e.store.work.get('w2')!, status: 'blocked', blocked: { kind: 'ffuslot', ref: 'pc', what: 'a slot', at: AT, by: `worker ${id}` } } as WorkItem;
  assert.equal(slotWaitsOf([w], T).length, 0, 'it keeps no place before work that may have a slot');
  assert.equal(slotWaitsOf([{ ...w, blocked: { ...w.blocked!, ref: 'other' } }], T).length, 1, 'another computer');
  const bar = e.machines.benchPrioritiesMsg('pc', {}).heavyBar!;
  assert.deepEqual([bar.sessions, /test: lagging/.test(bar.why)], [[id], true]);
});

test('w11267: the daemon keeps one file per project; a passed end, another session and a bad file bar nobody', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heavybar-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(await writeHeavyBar(root, 'hub', { why: 'lag', sessions: ['s1'] }, T), true);
  assert.equal(await writeHeavyBar(root, 'hub', { why: 'lag', sessions: ['s1'] }, T), false, 'unchanged');
  await writeHeavyBar(root, 'other', { why: 'timings', until: AT, sessions: ['s2'] }, T);
  assert.deepEqual(['s1', 's2', 's3', undefined].map(heavyBarReader(root, T - 1)), ['lag', 'timings', undefined, undefined]);
  assert.equal(heavyBarReader(root, T)('s2'), undefined, 'its time came while the portal was away');
  const DAY = 24 * 3_600_000;
  assert.equal(heavyBarReader(root, T + DAY + 1000)('s1'), undefined, 'a portal gone for a day bars nobody');
  await writeHeavyBar(root, 'hub', { why: 'lag', sessions: ['s1'] }, T + DAY);
  assert.equal(heavyBarReader(root, T + DAY + 1000)('s1'), 'lag', 'said again, unchanged: still on');
  await writeHeavyBar(root, 'hub', { why: 'lag', sessions: ['s1'] }, T);
  await writeHeavyBar(root, 'hub', undefined);
  assert.deepEqual(['s1', 's2'].map(heavyBarReader(root, T - 1)), [undefined, 'timings'], "lifting one project's leaves the other's");
  fs.writeFileSync(path.join(root, 'no-new-heavy-work.hub.json'), '{');
  assert.equal(heavyBarReader(root)('s1'), undefined);
});

test('w11267: ffu-slot hands a barred worker no new slot and no place in line; the slot it holds stays its own', async (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const o = { live, owners: Object.fromEntries(live.map((s) => [s, own('active')])), max: 3 };
  const slot = takeSlot(at(root, 'aaaa1111', NOW, o), { remote });
  await writeHeavyBar(root, 'hub', { why: 'lag', sessions: ['aaaa1111', 'bbbb2222'] }, NOW);
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, o), { remote }), slot);
  assert.throws(() => takeSlot(at(root, 'bbbb2222', NOW, o), { remote }), (err: Error) => err instanceof HeavyWorkOff && /no new build slot on this computer.*lag.*let CI build and test it/.test(err.message));
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW, o)), 3, 'not 4, which says to wait');
  assert.equal(readSlotState(root).waiters?.some((w) => w.session === 'bbbb2222') ?? false, false);
  assert.notEqual(takeSlot(at(root, 'cccc3333', NOW, o), { remote }), slot, 'a worker no portal named');
});

test('w11267: a barred worker gets no new Unity slot; one whose editor is up, or whose run holds one, goes on', () => {
  const req = (id: string, o: Partial<SlotRequest> = {}): SlotRequest => ({ id, holder: `pid:${id}`, count: 1, pid: 1000 + Number(id), label: id, createdAt: NOW, session: 's1', ...o });
  const places = [{ holder: 'sandbox:up', path: 'D:\\ff\\up', editorUp: true }] as Place[];
  const run = (requests: SlotRequest[]) => assess({ platform: 'win32', procs: [], requests, places, limit: 5, now: NOW, heavyBarOf: (s) => (s === 's1' ? 'lag' : undefined) });
  const a = run([req('1'), req('2', { session: 's2' }), req('3', { holder: 'sandbox:up' }), req('4', { grantedAt: NOW })]);
  assert.deepEqual(a.deny.map((d) => d.id), ['1']);
  assert.match(a.deny[0]!.why, /takes no new heavy work \(lag\)/);
  assert.deepEqual([...a.grant].sort(), ['2', '3']);
});

test('w11267: a worker there starts no new editor; one that is up, or an owner\'s yes, goes on', async (t) => {
  const e = await env(t);
  const bar = (info: object, up: boolean) => (e.agents as unknown as { editorBarOf(i: object, m: string, up: boolean): { key: string } | undefined }).editorBarOf(info, 'pc', up)?.key;
  await e.auto('w3');
  await until('the game worker starts', () => e.workers('w3') === 1);
  const info = e.store.sessions.get(e.store.work.get('w3')!.sessionIds![0]!)!;
  assert.equal(bar(info, false), undefined, 'control: off');
  await e.set();
  assert.deepEqual([bar(info, false), bar(info, true)], ['noNewHeavyWork', undefined]);
  const w3 = e.store.work.get('w3')!;
  w3.heavyWorkYes = { request: 'w3', machine: 'pc', by: 'Loth', userId: LOTH.userId, at: AT, saidAt: AT, words: 'Yes' };
  assert.equal(bar(info, false), undefined);
});

test('w11267: capacity counts no ffu slot on the computer and still shows agent room', () => {
  const c = { id: 'm5', online: true, live: 0, midTurn: 1, maxAgents: 6, sandboxes: 1, maxSandboxes: 3, freeSandboxes: 1, editors: 0, maxEditors: 2, ffuSlotsFree: 2 } as Computer;
  assert.equal(capacityOf(c).ffuWhy, undefined);
  const on = capacityOf({ ...c, noNewHeavyWork: 'lag' });
  assert.deepEqual([on.ffuWhy, on.agents.why], ['no new heavy work', undefined]);
});

test("w11267: a start that never began moves off the computer though its fresh branch tracks origin/master; one with work there stays", () => {
  const info = { id: 'w2', kind: 'game' } as unknown as MoveFacts['requests'][number];
  const git = { dirty: 0, untracked: 0, ahead: 0, upstream: 'origin/master' } as unknown as MoveFacts['git'];
  const pc = { id: 'pc', online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 1, maxSandboxes: 3, freeSandboxes: 1, memUsedBytes: 8 * 1024 ** 3, memTotalBytes: 64 * 1024 ** 3, editors: 0, maxEditors: 2, platform: 'win32' } as Computer;
  const facts = (o: Partial<MoveFacts> = {}, g: object = {}) => ({ machine: 'm5', released: false, neverRan: true, noBuild: 'lag', branch: 'sandbox-alpha', canSave: false, requests: [info], places: [pc], prefs: {}, git: { ...git, ...g }, ...o }) as MoveFacts;
  assert.equal((moveDecision(facts()) as { move?: { to: string } }).move?.to, 'pc');
  const stays = (f: MoveFacts, re: RegExp) => assert.match((moveDecision(f) as { stay?: string }).stay ?? '', re);
  stays(facts({ neverRan: undefined }), /does not track its own remote branch/);
  stays(facts({}, { dirty: 1 }), /uncommitted work/);
  stays(facts({}, { ahead: 1 }), /commits may exist only on m5/);
  stays(facts({}, { ahead: undefined }), /does not track its own remote branch/);
  stays(facts({}, { upstream: undefined }), /no upstream/);
});
