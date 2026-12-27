// w11267: the per-computer noNewHeavyWork setting. On 2026-12-24 automatic placement started FFU build workers on BEAST and
// the m5 while a note (w11226) asked for no heavy work there: placement reads no notes. While the setting is on, automatic
// placement and start_agent keep heavy work off the computer; work that needs only an agent slot still starts there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FfuSlotsReport, SessionInfo, WorkItem } from '../shared/types.ts';
import { barredWorkOf, heavyWorkOf, unfitWhy } from '../shared/capacity.ts';
import { WORK_SETTING_DEFAULTS, workBarText, workBarsOf, workSettingOf } from '../shared/workSettings.ts';
import { ffuMovePass } from './ffuMove.ts';
import { busyReasons, fitOf, hasAgentRoom, hasRoom, pickComputer, roomNow, type Computer } from './placement.ts';
import { BEN, CARA, LOTH, OWNERS, agentsRoom, putRequests, setupOnMachine, until } from './orchestratorsTestKit.ts';

const WHY = 'test: it is lagging';
const FFU = 'Final-Factory/ffu';
const box = (id: string, o: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 1, maxSandboxes: 3, freeSandboxes: 1, memUsedBytes: 8 * 1024 ** 3, memTotalBytes: 64 * 1024 ** 3, editors: 0, maxEditors: 2, platform: 'win32', ...o }) as Computer;
const work = (o: Record<string, unknown> = {}) => ({ id: 'w5', needs: 'agent' as const, title: 'fix the portal tests', brief: 'read the logs', notes: [], ...o });
type W = Parameters<typeof unfitWhy>[0];

const HEAVY: Record<string, Record<string, unknown>> = {
  'no mark': { needs: undefined },
  game: { needs: 'game' },
  ffu: { repo: FFU },
  pair: { pair: { legs: 2 } },
  timed: { timedLeg: true },
  window: { windowMark: { window: true, at: '2026-12-24T10:00:00Z', by: 'lothsahn', note: 'takes a still' } },
  'load test': { title: 'relay load test', brief: 'run a stress test on the relay for an hour' },
};

test('w11267: every kind of heavy work is kept off the computer, with the setting and its reason named; light work is not', () => {
  const fit = { m5: fitOf(box('m5', { noNewHeavyWork: WHY })), pc: fitOf(box('pc')) };
  for (const [what, o] of Object.entries(HEAVY)) {
    assert.ok(heavyWorkOf(work(o) as W), what);
    assert.match(unfitWhy(work(o) as W, 'm5', fit) ?? '', /^m5 takes no new heavy work \(noNewHeavyWork: test: it is lagging\)/, what);
    assert.equal(unfitWhy(work(o) as W, 'pc', fit), undefined, `control: ${what}`);
  }
  assert.equal(unfitWhy(work({ repo: 'Final-Factory/ff-factory' }) as W, 'm5', fit), undefined);
  const bar = barredWorkOf({ noNewHeavyWork: WHY }, work({ repo: FFU }) as W, '', 'm5')!;
  assert.match(workBarText('m5', bar), /work that needs only an agent slot still goes there\. It waits for another computer, or for the setting's end\. An owner can let one request/);
});

test('w11267: placement picks another computer for game and FFU work, none when there is no other, and the computer itself for light work', () => {
  const m5 = box('m5', { noNewHeavyWork: WHY });
  const full = box('pc', { midTurn: 6 });
  assert.equal(hasRoom(m5), false);
  assert.ok(busyReasons(m5).some((r) => /takes no new heavy work \(test: it is lagging\)/.test(r)));
  assert.equal(hasAgentRoom(m5), true);
  const ffu = pickComputer([m5, box('pc')], undefined, { ffu: true }, 'agent');
  assert.equal(ffu?.pick.id, 'pc');
  assert.match(ffu!.why, /m5 left out: no new heavy work there/);
  assert.equal(pickComputer([m5, full], undefined, { ffu: true }, 'agent'), undefined, 'FFU work waits');
  assert.equal(pickComputer([m5, full], undefined, {}, 'game'), undefined, 'game work waits');
  assert.equal(pickComputer([m5, full], undefined, {}, 'agent')?.pick.id, 'm5', 'light work starts there');
  const room = roomNow([m5]);
  assert.deepEqual([room.game, room.agent], [[], ['m5']]);
});

test('w11267: a worker waiting for an ffu slot is not offered a move to the computer', () => {
  const NOW = Date.parse('2026-12-24T12:00:00Z');
  const slots = (free: boolean): FfuSlotsReport => ({ at: new Date(NOW - 60_000).toISOString(), max: 1, slots: [{ id: 'slot1', free, stale: false, ...(free ? {} : { holder: 'h1' }) }] }) as FfuSlotsReport;
  const waiters = [{ session: 's1', since: new Date(NOW - 74 * 60_000).toISOString(), seen: new Date(NOW - 30_000).toISOString() }];
  const said = (o: Partial<Computer>) => {
    const out: string[] = [];
    ffuMovePass(
      {
        places: [box('pc', { ffuSlotFree: false, ffuSlotsFull: 'all held' }), box('m5', { ffuSlotFree: true, ...o })],
        statsOf: (id) => ({ ffuSlots: id === 'pc' ? { ...slots(false), waiters } : slots(true) }),
        session: (id) => ({ id, kind: 'worker', status: 'idle', machineId: 'pc', machineSandbox: 'agent-1', pendingPermissions: [] }) as unknown as SessionInfo,
        openWork: () => [{ id: 'w5', title: 'ffu work' }],
        told: new Map(),
        report: (t) => out.push(t),
      },
      NOW,
    );
    return out;
  };
  assert.equal(said({}).length, 1, 'control: offered with the setting off');
  assert.deepEqual(said({ noNewHeavyWork: WHY }), []);
});

test('w11267: off on every computer by default, and nothing has it in the defaults table', () => {
  for (const id of ['m5', 'beast', 'lothlaptop', 'lothdesktop', 'm3', 'biscuit']) assert.equal(workSettingOf(id, 'noNewHeavyWork'), undefined, id);
  for (const d of Object.values(WORK_SETTING_DEFAULTS)) assert.equal(d.noNewHeavyWork, undefined);
});

/** One computer, pc, with room, auto-dispatch live, and light folders made at once. */
async function env(t: Parameters<typeof setupOnMachine>[0]) {
  const e = await setupOnMachine(t, { autoDispatch: 'live', people: OWNERS }, { sandboxes: ['alpha', 'beta', 'gamma'] });
  agentsRoom(e.agents, ['pc']);
  putRequests(e.store, [
    { id: 'w1', status: 'new', needs: 'agent', repo: 'Final-Factory/ff-factory' },
    { id: 'w2', status: 'new', needs: 'agent', repo: FFU },
    { id: 'w3', status: 'new', needs: 'game' },
    { id: 'w4', status: 'new', needs: 'agent', requestedBy: LOTH, requesters: [LOTH] },
    { id: 'w5', status: 'new', needs: 'agent', requestedBy: CARA, requesters: [CARA] },
  ]);
  let n = 0;
  e.machines.offersLight = () => true;
  e.machines.createLightFolder = (async () => e.store.machines.get('pc')!.sandboxes![n++]!) as unknown as typeof e.machines.createLightFolder;
  const disp = e.dispatcher().info;
  const set = (value: string, o: Record<string, unknown> = { work_id: 'w4' }, by = disp) => e.call(by, 'machine_settings', { machine: 'pc', setting: 'noNewHeavyWork', value, why: WHY, ...o });
  const start = (work_id: string) => e.call(disp, 'start_agent', { machine: 'pc', prompt: 'Do it', title: 'link leg', work_id });
  const inside = e.agents as unknown as { assessAndRunAutoDispatch(w: WorkItem, trigger: string): Promise<string> };
  const auto = (id: string) => inside.assessAndRunAutoDispatch(e.store.work.get(id)!, 'capacity_freed');
  const workers = (id: string) => e.store.work.get(id)!.sessionIds?.length ?? 0;
  return { ...e, disp, set, start, auto, workers };
}

test('w11267: auto-dispatch starts no heavy request on the computer and still starts a light one', async (t) => {
  const e = await env(t);
  const on = await e.set('on');
  assert.equal(on.isError, false, on.text);
  for (const id of ['w2', 'w3']) {
    await e.auto(id);
    assert.equal(e.workers(id), 0, id);
  }
  await e.auto('w1');
  await until('the light worker starts', () => e.workers('w1') === 1);
});

test('w11267: control: with the setting off, auto-dispatch starts the FFU request there', async (t) => {
  const e = await env(t);
  await e.auto('w2');
  await until('the FFU worker starts', () => e.workers('w2') === 1);
});

test('w11267: start_agent refuses heavy work by name there and starts light work; off lets heavy work in again', async (t) => {
  const e = await env(t);
  await e.set('on');
  for (const id of ['w2', 'w3']) {
    const r = await e.start(id);
    assert.equal(r.isError, true, id);
    assert.match(r.text, /pc takes no new heavy work \(noNewHeavyWork: test: it is lagging/, id);
    assert.equal(e.workers(id), 0, id);
  }
  const light = await e.start('w1');
  assert.equal(light.isError, false, light.text);
  const off = await e.set('off');
  assert.match(off.text, /pc: noNewHeavyWork is off now \(was on\)/);
  const r = await e.start('w2');
  assert.equal(r.isError, false, r.text);
});

test('w11267: only an owner sets or lifts it: their own orchestrator, or the dispatcher with an open request an owner asked for', async (t) => {
  const e = await env(t);
  const refused = async (p: ReturnType<typeof e.set>, re: RegExp) => {
    const r = await p;
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, re);
  };
  await refused(e.set('on', {}), /passes work_id/);
  await refused(e.set('on', { work_id: 'w99' }), /no request w99 here/);
  await refused(e.set('on', { work_id: 'w5' }), /no owner asked for w5/);
  await refused(e.set('on', {}, e.chat(CARA).info), /an owner's to set or lift/);
  assert.equal(workSettingOf('pc', 'noNewHeavyWork'), undefined);
  await refused(e.set('on', {}, e.chat(BEN).info), /needs an end: until .* or until_request/);
  const ben = await e.set('on', { until: '2999-01-01T00:00:00Z' }, e.chat(BEN).info);
  assert.equal(ben.isError, false, ben.text);
  assert.match(e.store.machines.get('pc')!.workSettings!.noNewHeavyWork!.by, /Ben's orchestrator/);
  for (const value of ['off', 'default']) await refused(e.set(value, {}, e.chat(CARA).info), /an owner's to set or lift/);
  assert.match(workSettingOf('pc', 'noNewHeavyWork') ?? '', /^test: it is lagging/);
  e.store.work.get('w4')!.status = 'done';
  await refused(e.set('off'), /w4 is done/);
  assert.equal((await e.set('default', {}, e.chat(LOTH).info)).isError, false);
  assert.equal(e.store.machines.get('pc')!.workSettings, undefined);
  // the other settings ask for no such right, as before
  assert.equal((await e.call(e.disp, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value: 'on', why: 'test' })).isError, false);
});

test("w11267: the daemon, whose file other projects' daemons read, hears neither the setting nor a timed-run refusal it causes", async (t) => {
  const e = await env(t);
  await e.set('on');
  assert.deepEqual(Object.keys(workBarsOf('pc')), ['noNewHeavyWork']);
  assert.match(e.machines.noTimedRuns('pc')?.why ?? '', /takes no new heavy work/, 'the portal places no timed run there');
  const msg = e.machines.benchPrioritiesMsg('pc', {});
  assert.equal(msg.noTimedRuns, undefined);
  assert.equal(msg.workBars, undefined);
  await e.call(e.disp, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value: 'on', why: 'test' });
  const both = e.machines.benchPrioritiesMsg('pc', {});
  assert.deepEqual(Object.keys(both.workBars ?? {}), ['noGpuWork']);
  assert.match(both.noTimedRuns?.why ?? '', /takes no GPU work/);
});

test('w11267: a worker already on a heavy request there is still told things and linked again; a new session or another heavy request is refused', async (t) => {
  const e = await env(t);
  const began = await e.start('w2');
  assert.equal(began.isError, false, began.text);
  const id = /Started agent (\w+)/.exec(began.text)![1]!;
  await until('it is between turns', () => e.sessions.get(id).info.status === 'idle');
  await e.set('on');
  const tell = (o: Record<string, unknown>) => e.call(e.disp, 'message_agent', { session_id: id, text: 'Carry on.', ...o });
  const own = await tell({ work_id: 'w2' });
  assert.equal(own.isError, false, own.text);
  const link = await e.call(e.disp, 'decide_work', { id: 'w2', action: 'link', session_ids: [id], title: 'link leg', note: 'the same worker again' });
  assert.equal(link.isError, false, link.text);
  const other = await e.call(e.disp, 'decide_work', { id: 'w3', action: 'link', session_ids: [id], title: 'link leg', note: 'one more' });
  assert.equal(other.isError, true, other.text);
  assert.match(other.text, /pc takes no new heavy work/);
  for (const o of [{ work_id: 'w2', session: 'new', session_reason: 'a clean start' }, { work_id: 'w3', title: 'link leg' }]) {
    const r = await tell(o);
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /pc takes no new heavy work/);
  }
  assert.equal(e.workers('w3'), 0);
});

test('w11267: a stopped worker resumes there while it has its sandbox or has no open request; one on heavy work that gave it up goes elsewhere', async (t) => {
  const e = await env(t);
  await e.set('on');
  const info = (o: Partial<SessionInfo> = {}) => ({ id: 's1', kind: 'worker', title: 'x', status: 'stopped', turns: 3, sdkSessionId: 'x1', machineId: 'pc', machineSandbox: 'alpha', pendingPermissions: [], ...o }) as unknown as SessionInfo;
  const released = { placeReleased: { at: '2026-12-24T10:00:00Z', sandbox: 'alpha', branch: 'feature/x', why: 'it waits on CI' } } as Partial<SessionInfo>;
  const place = (e.agents as unknown as { placeAgain: { answer(i: SessionInfo): string | undefined } }).placeAgain;
  const HELD = /^no sandbox on pc for .*takes no new heavy work/;
  for (const id of ['w1', 'w2', 'w3']) e.store.work.get(id)!.sessionIds = [];
  const on = (id: string) => {
    for (const w of e.store.work.values()) w.sessionIds = w.id === id ? ['s1'] : [];
  };
  for (const id of ['w2', 'w3']) {
    on(id);
    assert.equal(e.agents.workBarOfWorker(info(), 'pc'), undefined, `${id}: its checkout is there`);
    assert.doesNotMatch(place.answer(info()) ?? '', HELD, id);
    assert.equal(e.agents.workBarOfWorker(info(released), 'pc')?.key, 'noNewHeavyWork', id);
    assert.match(place.answer(info(released)) ?? '', HELD, id);
    assert.equal(e.agents.workBarOfWorker(info({ machineId: 'other' }), 'pc')?.key, 'noNewHeavyWork', `${id}: not moved there`);
  }
  on('w2');
  const queued = info({ turns: 0, sdkSessionId: undefined });
  assert.match(place.answer(queued) ?? '', HELD, 'a start that has not begun is new work');
  const ffu = info();
  place.answer(ffu);
  assert.equal(ffu.placeReleased, undefined, 'not sent to a light folder, which would hold it');
  // with noLoadTests on too, a load test's worker that has its sandbox still resumes there
  await e.call(e.disp, 'machine_settings', { machine: 'pc', setting: 'noLoadTests', value: 'on', why: 'test' });
  on('w3');
  Object.assign(e.store.work.get('w3')!, { title: 'relay load test', brief: 'run a stress test on the relay for an hour' });
  assert.equal(e.agents.workBarOfWorker(info(), 'pc')?.key, 'noLoadTests');
  assert.doesNotMatch(place.answer(info()) ?? '', HELD, 'as with noLoadTests alone');
  assert.match(place.answer(info(released)) ?? '', HELD);
  on('w1');
  assert.doesNotMatch(place.answer(info(released)) ?? '', HELD, 'light work');
  on('none');
  assert.doesNotMatch(place.answer(info(released)) ?? '', HELD, 'no open request');
});

test("w11267: a person's own start from the dashboard is refused there but in a light agent folder, and the entry names who asked", async (t) => {
  const e = await env(t);
  assert.equal(e.agents.heavyStartRefusal('pc/alpha'), undefined, 'control: off');
  await e.set('on');
  assert.match(e.store.machines.get('pc')!.workSettings!.noNewHeavyWork!.by, /^the dispatcher for \S.* \(w4\)$/);
  assert.match(e.agents.heavyStartRefusal('pc/alpha') ?? '', /pc takes no new heavy work/);
  e.store.machines.get('pc')!.sandboxes!.find((s) => s.id === 'beta')!.kind = 'light';
  assert.equal(e.agents.heavyStartRefusal('pc/beta'), undefined);
});
