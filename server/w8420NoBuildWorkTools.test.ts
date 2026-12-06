// w8420: the tool paths that put work on a named computer refuse build and test work on one that takes none (LothLaptop):
// a pair run's leg, message_agent handing a worker there a new request, a timed leg pinned there; and a worker that does
// start there is told in its first words to work only by reading. The test kit's computers are pc and beast, so pc stands
// in for LothLaptop here (the noBuildWork setting, w8509, set on pc).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORK_SETTING_DEFAULTS, noBuildWorkOf } from './machines.ts';
import { agentsRoom, BEN, putRequests, setupOnMachine, startedFor, T0, twoComputers } from './orchestratorsTestKit.ts';
import type { Machine, MachineSandbox } from '../shared/types.ts';
import type { Agents } from './agents.ts';

const WHY = 'test: pc stands in for LothLaptop, which takes no build or test work';
function pcTakesNoBuildWork(t: { after: (fn: () => void) => void }) {
  WORK_SETTING_DEFAULTS.pc = { noBuildWork: WHY };
  t.after(() => delete WORK_SETTING_DEFAULTS.pc);
}

test('w8420: the policy reads any id case (a machine id is lower-case, a person writes LothLaptop)', () => {
  WORK_SETTING_DEFAULTS.lothlaptop = { ...WORK_SETTING_DEFAULTS.lothlaptop, noBuildWork: WHY };
  assert.equal(noBuildWorkOf('LothLaptop'), WHY);
  assert.equal(noBuildWorkOf({ id: 'LOTHLAPTOP' }), WHY);
  delete WORK_SETTING_DEFAULTS.lothlaptop!.noBuildWork;
});

test("w8420: a pair run's leg on a computer that takes no build or test work is refused, host or client, and nothing starts", async (t) => {
  const { store, call, dispatcher } = await twoComputers(t);
  pcTakesNoBuildWork(t);
  putRequests(store, [{ id: 'w2', by: BEN, status: 'queued', queuedFor: { at: T0 }, pair: { legs: 2 } }]);
  for (const [host, client] of [['beast/slot1', 'pc/alpha'], ['pc/alpha', 'beast/slot1']]) {
    const r = await call(dispatcher().info, 'start_agent', { work_id: 'w2', prompt: 'Run MP-lowore-pin-pair.', title: 'pair', sandbox: host, pair_sandboxes: [client] });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /pc takes no build or test work \((noBuildWork: )?test: pc stands in.*a pair run.*Nothing was started\./);
    assert.deepEqual(store.work.get('w2')!.sessionIds, []);
  }
});

test('w8420: message_agent hands a worker on that computer no new build or test request; a read-only one, or its own request, still goes', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1', needs: 'agent' }, { id: 'w2', needs: 'game' }, { id: 'w3', needs: 'agent', repo: 'Final-Factory/ffu' }, { id: 'w4', needs: 'agent' }]);
  const a = await startedFor(env, 'w1');
  pcTakesNoBuildWork(t);
  for (const id of ['w2', 'w3']) {
    const r = await call(dispatcher().info, 'message_agent', { session_id: a.id, work_id: id, text: 'Take this one too.' });
    assert.equal(r.isError, true, `${id}: ${r.text}`);
    assert.match(r.text, new RegExp(`^(ERROR: )?pc takes no build or test work \\((noBuildWork: )?test: pc stands in.*Start a worker for ${id} on another computer`));
    assert.ok(!store.work.get(id)!.sessionIds.includes(a.id), `${id} was not linked`);
  }
  const own = await call(dispatcher().info, 'message_agent', { session_id: a.id, work_id: 'w1', text: 'Carry on.' });
  assert.equal(own.isError, false, own.text);
  const read = await call(dispatcher().info, 'message_agent', { session_id: a.id, work_id: 'w4', text: 'Read the logs and say what you see.', title: 'read the logs' });
  assert.equal(read.isError, false, `READ: ${read.text}`);
});

test('w8420: a worker on that computer is told in its first words to work only by reading; elsewhere nothing is said', (t) => {
  return setupOnMachine(t).then(({ agents, store }) => {
    const m = store.machines.get('pc')! as Machine;
    const sb = m.sandboxes![0] as MachineSandbox;
    const brief = (agents as unknown as { machineSandboxBrief(m: Machine, sb: MachineSandbox): string }).machineSandboxBrief.bind(agents);
    assert.doesNotMatch(brief(m, sb), /takes no build or test work/);
    pcTakesNoBuildWork(t);
    assert.match(brief(m, sb), /\*\*This computer takes no build or test work\*\* \(w8420: test: pc stands in.*Work here only by reading: no build .*no test run .*no timing or bench run, no game player/);
  });
});

test('w8420: placement and the daemon are told that computer takes no timed runs (so a timed pin there is refused)', async (t) => {
  const { agents, machines } = await twoComputers(t);
  pcTakesNoBuildWork(t);
  const p = (agents as unknown as Agents).places().find((c) => c.id === 'pc');
  assert.match(p?.noTimedRuns ?? '', /^it takes no build or test work: test: pc stands in/);
  assert.match(machines.noTimedRuns('pc')?.why ?? '', /^it takes no build or test work/);
  assert.deepEqual(machines.noTimedRuns('pc')?.elsewhere.includes('pc'), false);
  assert.equal(machines.noTimedRuns('beast'), undefined);
});

test('w8420: a start there of game or FFU work is refused before its pin is saved; read-only agent work starts there', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1', needs: 'agent' }, { id: 'w2', needs: 'game' }, { id: 'w3', needs: 'agent', repo: 'Final-Factory/ffu' }]);
  pcTakesNoBuildWork(t);
  for (const [id, re] of [['w2', /game-repo work/], ['w3', /FFU work/]] as const) {
    const where = id === 'w2' ? { sandbox: 'pc/alpha' } : { machine: 'pc' };
    const r = await call(dispatcher().info, 'start_agent', { ...where, prompt: 'Fix it', title: `${id}: fix`, work_id: id, pin_words: 'lothsahn: "run it on pc"' });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /pc takes no build or test work/);
    assert.match(r.text, re);
    assert.equal(store.work.get(id)!.machinePin, undefined, `${id}: a refused start leaves no pin`);
    assert.deepEqual(store.work.get(id)!.sessionIds, []);
  }
  const a = await startedFor(env, 'w1');
  assert.equal(store.sessions.get(a.id)!.machineId, 'pc', 'read-only agent work starts there by name');
  // decide_work link: no build or test request is linked to that worker either (review of #2011, B3)
  const link = await call(dispatcher().info, 'decide_work', { id: 'w2', action: 'link', note: 'Already on it.', session_ids: [a.id], title: 'game fix' });
  assert.equal(link.isError, true, link.text);
  assert.match(link.text, /pc takes no build or test work.*w2 is not linked/);
  assert.ok(!store.work.get('w2')!.sessionIds.includes(a.id));
});

test('w8420 third review: an extra agent with no request is refused there (nothing shows it reads only); a read-only worker there starts no editor or Live view', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1', needs: 'agent' }]);
  const a = await startedFor(env, 'w1');
  pcTakesNoBuildWork(t);
  const before = store.sessions.size;
  const r = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Build the Windows player and run the PlayMode tests', title: 'build', extra_agent: true, for_user: 'ben' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /pc takes no build or test work \((noBuildWork: )?test: pc stands in.*game-repo work/);
  assert.equal(store.sessions.size, before, 'nothing started');
  const h = a.h as unknown as Record<string, (x: unknown) => Promise<string>>;
  for (const [name, args] of [['unity', { action: 'start' }], ['unity', { action: 'restart' }], ['live_view', { action: 'start' }]] as const) {
    const out = String(await h[name]!(args));
    assert.match(out, /^Refused: pc takes no build or test work/, `${name} ${args.action}: ${out}`);
  }
});

test('w8420 third review: decide_work queue refuses needs naming only that computer for build work; read-only work may wait there', async (t) => {
  const { store, call, dispatcher } = await twoComputers(t);
  pcTakesNoBuildWork(t);
  putRequests(store, [
    { id: 'w2', by: BEN, status: 'new', needs: 'game', title: 'fix the belt bug', brief: 'fix and run EditMode tests' },
    { id: 'w3', by: BEN, status: 'new', needs: 'agent', title: 'read the logs', brief: 'read only' },
  ]);
  const r = await call(dispatcher().info, 'decide_work', { id: 'w2', action: 'queue', needs: ['pc'], note: 'only pc has the hardware' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /pc takes no build or test work.*w2 is not queued on pc/);
  assert.equal(store.work.get('w2')!.queuedFor, undefined);
  const ok = await call(dispatcher().info, 'decide_work', { id: 'w3', action: 'queue', needs: ['pc'], note: 'read it there' });
  assert.equal(ok.isError, false, ok.text);
});

test('w8420 eighth review: decide_work pin refuses that computer for build work; read-only work may be pinned there', async (t) => {
  const { store, call, dispatcher } = await twoComputers(t);
  pcTakesNoBuildWork(t);
  putRequests(store, [
    { id: 'w2', by: BEN, status: 'new', needs: 'game', title: 'fix the belt bug', brief: 'fix and run EditMode tests' },
    { id: 'w3', by: BEN, status: 'new', needs: 'agent', title: 'read the logs', brief: 'read only' },
  ]);
  const r = await call(dispatcher().info, 'decide_work', { id: 'w2', pin: 'pc', note: 'only pc has the hardware' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /pc takes no build or test work.*w2 is not pinned to pc/);
  assert.equal(store.work.get('w2')!.machinePin, undefined);
  const ok = await call(dispatcher().info, 'decide_work', { id: 'w3', pin: 'pc', note: 'read it there' });
  assert.equal(ok.isError, false, ok.text);
});
