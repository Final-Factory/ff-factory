// w11611: a dropped link is no computer crash. Final Factory's daemons reach its portal through the main portal, so the main
// portal's restart (2026-12-26 19:23Z) cut LothDesktop's link while Final Factory's portal ran on. These tests drive the
// real path: Machines.detach, then the daemon's hello with its boot time.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { noteBench, liveCrashHolds, openCrashHolds, restarted, type PlayerSeen } from './crashHolds.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { agentsRoom, firstTurn, putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import type { RemoteSession } from './machines.ts';

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

interface MachinesInside {
  detach(id: string): void;
  onMessage(id: string, msg: unknown): void;
  expectDrop(id: string, why: string | false): void;
  playerSeen: Map<string, PlayerSeen>;
  droppedAt: Map<string, number>;
  bootedAt: Map<string, string>;
}

/** A worker of w1 on pc, mid-turn, with its game player's ticket seen a minute ago; pc booted three hours ago. */
async function rig(t: TestContext) {
  const { store, agents, sessions, o, dispatcher, call } = await setupOnMachine(t);
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }]);
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Fix it', title: 'w1: fix', work_id: 'w1' });
  const id = /Started agent (\w+)/.exec(started.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  const m = agents.machines as unknown as MachinesInside;
  const boot = iso(Date.now() - 180 * MIN);
  const hello = (bootedAt: string | undefined, live: string[]) => m.onMessage('pc', { type: 'hello', protocol: 1, live, ...(bootedAt ? { bootedAt } : {}) });
  const midTurn = () => {
    const h = sessions.sessions.get(id) as unknown as RemoteSession;
    h.liveFlag = true;
    h.seenLive = true;
    info.status = 'running';
    const seen: PlayerSeen = new Map();
    noteBench(seen, { mode: 'shared', running: [{ ticket: 't', mode: 'shared', what: 'running player pid 9 slot 0', session: id }], runningCount: 1, waiting: 0 }, Date.now() - MIN);
    m.playerSeen.set('pc', seen);
  };
  hello(boot, [id]);
  midTurn();
  const w = store.work.get('w1')!;
  const told = () => JSON.stringify([agents.waker.pending(id)?.note ?? '', store.readTranscript(id)]);
  const unheard = (when: string) => {
    assert.equal(liveCrashHolds(w).length, 0, `${when}: no crash hold`);
    assert.equal(agents.benchPriorities('pc')[id]?.crashHold, undefined, `${when}: the guard refuses nothing`);
    assert.doesNotMatch(told(), /crash hold/i, `${when}: its worker hears of none`);
    assert.ok(!w.log.some((l) => /crash hold/i.test(l)), `${when}: nor does its log`);
  };
  const watch = new BlockerWatch({ store, orchestrators: o, online: (x) => (x === 'pc' ? true : undefined) });
  return { store, agents, o, m, id, info, boot, hello, midTurn, w, told, unheard, watch };
}

test("w11611: the main portal's restart cuts a project portal's link to a computer (it is relayed through the main portal): no crash, no hold, nothing said", async (t) => {
  const r = await rig(t);
  r.m.detach('pc');
  assert.equal(openCrashHolds(r.w).length, 1, 'kept as a question for the next hello');
  r.unheard('while the link is down');
  r.hello(r.boot, [r.id]);
  assert.equal(openCrashHolds(r.w).length, 0);
  assert.equal(r.w.status, 'active');
  r.unheard('once it is back');
});

test("w11611: a project portal that restarts itself while the computer's link is down settles it from its ledger: same boot, no hold; a later boot, a hold", async (t) => {
  for (const rebooted of [false, true]) {
    const r = await rig(t);
    r.m.detach('pc');
    // The new process: what the drop left is in the stored request only.
    r.m.droppedAt.clear();
    r.m.bootedAt.clear();
    r.w.crashHolds = JSON.parse(JSON.stringify(r.w.crashHolds));
    r.unheard('after the restart');
    r.hello(rebooted ? iso(Date.now()) : r.boot, rebooted ? [] : [r.id]);
    assert.equal(liveCrashHolds(r.w).length, rebooted ? 1 : 0);
    if (!rebooted) r.unheard('once it is back');
  }
});

test('w11611: a daemon update restarts the daemon, not the computer: no hold, even when its worker did not live through it, planned by this portal or not', async (t) => {
  for (const planned of [true, false]) {
    const r = await rig(t);
    if (planned) r.m.expectDrop('pc', 'was updated over its link');
    r.m.detach('pc');
    r.unheard('during the update');
    r.hello(r.boot, []);
    assert.equal(openCrashHolds(r.w).length, 0);
    await r.watch.tick();
    if (!planned) assert.match(r.told(), /Your turn stopped when pc went offline/, 'it is resumed as before');
    r.unheard('after the update');
  }
});

test('w11611: short network losses hold nothing, on a computer that had only just booted too, and with a daemon that says no boot time', async (t) => {
  const r = await rig(t);
  const justBooted = iso(Date.now() - MIN);
  for (const boot of [r.boot, justBooted, undefined]) {
    r.hello(boot, [r.id]);
    r.midTurn();
    r.m.detach('pc');
    r.hello(boot, []);
    assert.equal(openCrashHolds(r.w).length, 0, `boot ${boot}`);
    r.unheard(`boot ${boot}`);
    r.o.workersLived('pc', [r.id]);
  }
});

test("w11611: a real restart is still caught: the hold comes with the hello, the guard has it, the worker's resume says so, and only a person ends it", async (t) => {
  const r = await rig(t);
  const pushed: string[] = [];
  r.agents.machines.pushBenchPrioritiesTo = (id) => void pushed.push(id);
  r.m.detach('pc');
  r.unheard('while it is down');
  const boot = iso(Date.now());
  r.hello(boot, []);
  assert.equal(liveCrashHolds(r.w, 'pc')[0]?.booted, boot);
  assert.deepEqual(pushed, ['pc'], 'its guard hears it before a worker is resumed there');
  assert.deepEqual(r.agents.benchPriorities('pc')[r.id].crashHold?.requests, ['w1']);
  assert.match(r.w.log.find((l) => l.includes('crash hold on pc')) ?? '', /mid-turn \(its "running player pid 9 slot 0" ticket .*\) and booted again at \d\d:\d\dZ/);
  await r.watch.tick();
  assert.match(r.agents.waker.pending(r.id)?.note ?? '', /Crash hold \(w3740\): pc went offline while you ran a game player or a timed leg there and it restarted/);
  // A short loss after it, or its worker running on then, does not end a proven hold.
  r.midTurn();
  r.m.detach('pc');
  r.hello(boot, [r.id]);
  assert.equal(liveCrashHolds(r.w).length, 1);
});

test('w11611: a hold announced on a dropped link alone (before this change) ends when the boot time shows no crash, and its worker is told', async (t) => {
  const r = await rig(t);
  r.w.crashHolds = [{ machine: 'pc', at: iso(Date.now() - 10 * MIN), worker: r.id, why: 'its "probe" ticket there' }];
  r.hello(undefined, []);
  assert.equal(liveCrashHolds(r.w).length, 1, 'not known: it stays');
  r.hello(r.boot, []);
  assert.equal(liveCrashHolds(r.w).length, 0);
  assert.match(r.agents.waker.pending(r.id)?.note ?? '', /The crash hold on pc for w1 is over: pc has been up since .* did not crash/);
  assert.match(r.w.log.at(-1)!, /crash hold on pc is over/);
  // One whose computer did restart since stays, for a person to end.
  r.w.crashHolds = [{ machine: 'pc', at: iso(Date.now() - 10 * MIN), worker: r.id, why: 'its "probe" ticket there' }];
  r.hello(iso(Date.now() - 9 * MIN), []);
  assert.equal(liveCrashHolds(r.w).length, 1);
});

test('w11611: a boot counts as a restart only after the last word from the computer, clocks allowed for', () => {
  const heard = Date.parse('2026-12-26T19:23:30Z');
  const h = { at: iso(heard + 45_000), heardAt: iso(heard), bootBefore: '2026-12-20T08:00:00.000Z' };
  assert.equal(restarted(h, '2026-12-20T08:00:02.000Z'), false, 'the same boot, read again');
  assert.equal(restarted(h, iso(heard + 10_000)), true, 'booted before the portal noticed the silence');
  assert.equal(restarted(h, iso(heard - 2 * MIN)), true, 'its clock runs two minutes behind');
  assert.equal(restarted({ ...h, bootBefore: iso(heard - MIN) }, iso(heard - MIN + 1000)), false, 'just booted, then a blip');
  assert.equal(restarted(h, undefined), undefined);
  assert.equal(restarted(h, 'garbage'), undefined);
});
