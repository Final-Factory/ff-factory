// w10922: one request, one start. On 2026-12-24 auto-dispatch and the dispatcher's start_agent each started w10842 on biscuit,
// 3 s apart: both waited for their light folder before either held the request, and the override_duplicate given for an
// overlap with another request also waived "it already has a worker".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkItem } from '../shared/types.ts';
import { exclusionReason, type ExclusionFacts } from './exclusionAudit.ts';
import { agentsRoom, putRequests, setupOnMachine, until } from './orchestratorsTestKit.ts';
import { excludedMachinesFromText } from './timedLegPlace.ts';

type Inside = {
  startUnderWay(id: string): string | undefined;
  assessAndRunAutoDispatch(w: WorkItem, trigger: string): Promise<'handled' | 'wake_model'>;
  startFreshSession(old: unknown, item: WorkItem, a: unknown): Promise<string>;
  prepareForNewWork(...a: unknown[]): Promise<{ note: string }>;
};

const START = { machine: 'pc', prompt: 'Do it', title: 'link leg', work_id: 'w1' };
const OVERLAP = { override_duplicate: 'only the timed link leg, not w9' };

/** Agent-only w1 on a computer that makes light folders; each folder waits until the test lets it (`go`). */
async function env(t: Parameters<typeof setupOnMachine>[0]) {
  const e = await setupOnMachine(t, { autoDispatch: 'live' }, { sandboxes: ['alpha', 'beta', 'gamma'] });
  agentsRoom(e.agents, ['pc']);
  putRequests(e.store, [{ id: 'w1', status: 'new', needs: 'agent', repo: 'Final-Factory/ff-factory' }]);
  const asked: { go: () => void; fail: (why: string) => void }[] = [];
  const room = { folders: 1 };
  e.machines.offersLight = () => true;
  e.machines.createLightFolder = (async () => {
    const sb = e.store.machines.get('pc')!.sandboxes![asked.length]!;
    return new Promise((res, rej) => {
      asked.push({ go: () => res(sb), fail: (why) => rej(new Error(why)) });
      // A start that should have been refused fails here at once instead of waiting for ever.
      if (asked.length > room.folders) rej(new Error('TEST: a folder was asked for by a start that should be refused'));
    });
  }) as unknown as typeof e.machines.createLightFolder;
  const a = e.agents as unknown as Inside;
  const start = (extra: Record<string, unknown> = {}) => e.call(e.dispatcher().info, 'start_agent', { ...START, ...extra });
  const auto = () => a.assessAndRunAutoDispatch(e.store.work.get('w1')!, 'capacity_freed');
  const workers = () => e.store.work.get('w1')!.sessionIds;
  /** One start, its folder made at once. */
  const started = async (extra: Record<string, unknown> = {}) => {
    const n = asked.length;
    room.folders = n + 1;
    const p = start(extra);
    // A refusal answers before any folder is asked for.
    await Promise.race([p, until('its folder is asked for', () => asked.length === n + 1)]);
    asked[n]?.go();
    const r = await p;
    assert.equal(r.isError, false, r.text);
    return /Started agent (\w+)/.exec(r.text)![1]!;
  };
  return { ...e, a, asked, room, start, auto, workers, started };
}

test('w10922: auto-dispatch waits for its folder first: a start_agent with override_duplicate or another_worker is refused, one worker starts', async (t) => {
  const e = await env(t);
  const first = e.auto();
  await until('auto-dispatch asks for its folder', () => e.asked.length === 1);
  for (const extra of [OVERLAP, { ...OVERLAP, another_worker: 'a second pair of eyes' }]) {
    const r = await e.start(extra);
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /^ERROR: w1 is being started already: another start of it \(.*\) is starting it in pc/);
  }
  assert.equal(e.asked.length, 1, 'no folder made for a refused start');
  e.asked[0]!.go();
  assert.equal(await first, 'handled');
  assert.equal(e.workers().length, 1);
  assert.equal(e.a.startUnderWay('w1'), undefined, 'let go once linked');
});

test('w10922: start_agent waits for its folder first: auto-dispatch starts nothing, planned before or after it', async (t) => {
  const e = await env(t);
  const planned = (e.agents as unknown as { assessAutoDispatch(w: WorkItem, trigger: string): unknown }).assessAutoDispatch(e.store.work.get('w1')!, 'capacity_freed');
  assert.equal(typeof planned, 'function', 'auto-dispatch would start it');
  const first = e.start(OVERLAP);
  await until('start_agent asks for its folder', () => e.asked.length === 1);
  assert.equal(await (planned as () => Promise<string>)(), 'wake_model');
  assert.equal(await e.auto(), 'wake_model');
  assert.equal(e.asked.length, 1);
  e.asked[0]!.go();
  const r = await first;
  assert.equal(r.isError, false, r.text);
  assert.equal(e.workers().length, 1);
});

test('w10922: a start that fails lets the request go: the next one starts', async (t) => {
  const e = await env(t);
  const p = e.start();
  await until('it asks for its folder', () => e.asked.length === 1);
  assert.ok(e.a.startUnderWay('w1'));
  e.asked[0]!.fail('the daemon said no');
  assert.match((await p).text, /the daemon said no/);
  assert.equal(e.a.startUnderWay('w1'), undefined);
  await e.started();
  assert.equal(e.workers().length, 1);
});

test('w10922: with a worker on it, override_duplicate starts no second one and the refusal names it; another_worker does, and says why on the request', async (t) => {
  const e = await env(t);
  const one = await e.started();
  await until('its first turn', () => e.store.sessions.get(one)!.status === 'idle');
  const r = await e.start(OVERLAP);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, new RegExp(`^ERROR: w1 already has worker ${one} "w1: link leg" in pc/alpha \\(idle\\): .*another_worker`));
  const two = await e.started({ another_worker: 'a reviewer beside it' });
  assert.deepEqual(e.workers(), [one, two]);
  assert.match(e.store.work.get('w1')!.log.join('\n'), /one more worker on purpose: a reviewer beside it/);
});

test('w10922: a stopped or failed worker never locks its request: one still holding its sandbox takes another_worker, a released or failed one nothing', async (t) => {
  const e = await env(t);
  const one = await e.started();
  const info = () => e.store.sessions.get(one)!;
  await until('its first turn', () => info().status === 'idle');
  e.sessions.get(one).stop();
  await until('it stopped', () => info().status === 'stopped');
  assert.match((await e.start()).text, new RegExp(`w1 already has worker ${one} .*\\(stopped\\)`));
  const two = await e.started({ another_worker: 'the first one stopped' });
  const free = { heldSince: undefined, releaseDue: undefined };
  Object.assign(info(), free, { status: 'error' });
  Object.assign(e.store.sessions.get(two)!, free, { status: 'stopped', placeReleased: { at: new Date().toISOString(), sandbox: 'beta', branch: '', why: 'test' } });
  const three = await e.started();
  assert.ok(![one, two].includes(three));
});

test('w10922: a worker linked while start_agent waited is never doubled, another_worker or not', async (t) => {
  const e = await env(t);
  const one = await e.started();
  const w = e.store.work.get('w1')!;
  e.store.putWork({ ...w, sessionIds: [] });
  e.room.folders = 2;
  const p = e.start({ another_worker: 'IGNORED: it had none when asked' });
  await until('it asks for its folder', () => e.asked.length === 2);
  e.store.putWork({ ...e.store.work.get('w1')!, sessionIds: [one] });
  e.asked[1]!.go();
  const r = await p;
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, new RegExp(`w1 already has worker ${one} .*started while this start_agent waited`));
  assert.deepEqual(e.workers(), [one]);
});

test('w10922: a new session in a worker\'s sandbox holds the request while it waits for the sandbox', async (t) => {
  const e = await env(t);
  const one = await e.started();
  await until('its first turn', () => e.store.sessions.get(one)!.status === 'idle');
  let ready = () => {};
  const prepare = e.a.prepareForNewWork.bind(e.agents);
  e.a.prepareForNewWork = async (...a) => {
    await new Promise<void>((res) => (ready = res));
    return prepare(...a);
  };
  const p = e.call(e.dispatcher().info, 'message_agent', { session_id: one, text: 'Start over.', work_id: 'w1', title: 'link leg', session: 'new', session_reason: 'a clean context' });
  await until('it holds w1', () => e.a.startUnderWay('w1') !== undefined);
  assert.match((await e.start({ another_worker: 'x' })).text, /^ERROR: w1 is being started already/);
  ready();
  const r = await p;
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Started a NEW session/);
  assert.equal(e.a.startUnderWay('w1'), undefined);
});

const KNOWN = ['beast', 'biscuit', 'lothlaptop', 'm3'];

test('w10922: "no extra runner on biscuit" and its like bar no computer; a real exclusion does, beside one too', () => {
  const bars = (text: string) => Object.keys(excludedMachinesFromText(text, KNOWN)).sort();
  for (const text of [
    'no extra runner on biscuit',
    'One runner as now, no extra runner on biscuit or BEAST.',
    'Do not install a second CI runner on m3, biscuit.',
    'without config changes to biscuit',
    'no runner restart on biscuit',
  ]) assert.deepEqual(bars(text), [], text);
  for (const [text, ids] of [
    ['not on BEAST', ['beast']],
    ['Do NOT run on BEAST or LothLaptop', ['beast', 'lothlaptop']],
    ['never run it on a CI runner or BEAST', ['beast']],
    ['no timed runs on BEAST', ['beast']],
    ['no extra runner on biscuit, never run on biscuit', ['biscuit']],
    ['no extra runner on biscuit, not on BEAST', ['beast']],
    ['no extra runner on biscuit and avoid BEAST', ['beast']],
    ['not on BEAST, no extra runner on biscuit', ['beast']],
  ] as const) assert.deepEqual(bars(text), ids, text);
});

test('w10922: the audit reads the phrase the same way: a person\'s "no extra runner on biscuit" is no reason to keep work off it', () => {
  const facts: ExclusionFacts = { crashHolds: [], prefs: {}, config: {}, computers: [{ id: 'biscuit', online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 4, maxSandboxes: 5, freeSandboxes: 2 }] };
  const verdict = (constraints: string) => exclusionReason('biscuit', { id: 'w1', title: 'x', brief: '', constraints, notes: [] }, facts);
  assert.equal(verdict('no extra runner on biscuit'), undefined);
  assert.equal(verdict('not on biscuit')?.kind, 'person');
});
