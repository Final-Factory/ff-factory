// w11604: lifting a computer's hold (or connecting it, or restarting its portal) made a light folder for nearly every stopped
// worker at once: 23 folders and about 55 GB on biscuit for 5 places. The real daemons are in twoPortals.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIGHT_FOLDER_COPY_GB, LIGHT_FOLDER_GB, lightFolderGB, PlaceAgain, REFUSED_START_MS } from './placeAgain.ts';
import { ROOM_WAIT } from './resumeMove.ts';
import type { Machine, MachineSandbox, SessionInfo } from '../shared/types.ts';

const NOW = Date.parse('2026-12-26T18:00:00Z');
const GB = 1024 ** 3;
type W = SessionInfo & { live?: boolean };
const stopped = (id: string, over: Partial<SessionInfo> = {}): W =>
  ({ id, kind: 'worker', title: id, status: 'stopped', machineId: 'pc', machineSandbox: `gone-${id}`, turns: 3, sdkSessionId: `s-${id}`, pendingPermissions: [], placeReleased: { at: '2026-12-26T12:00:00Z', sandbox: `gone-${id}`, branch: '', why: 'it waited' }, ...over }) as unknown as W;
const folder = (id: string, sessionIds: string[] = []) => ({ id, name: id, path: `/r/agent-work/${id}`, kind: 'light', status: 'ready', unity: { state: 'stopped' }, sessionIds, createdAt: '2026-12-01T00:00:00Z' }) as unknown as MachineSandbox;

/** One computer: a send queue in order, a portal that sees `cap` places, a daemon that starts up to `daemonFree` more workers. */
function computer(workers: W[], o: { cap: number; daemonFree?: number; sandboxes?: MachineSandbox[]; freeGB?: number; warnGB?: number; platform?: Machine['platform'] }) {
  const machine = { id: 'pc', online: true, platform: o.platform ?? 'linux', sandboxes: o.sandboxes ?? [] } as unknown as Machine;
  let now = NOW;
  let daemonFree = o.daemonFree ?? Infinity;
  const queue = workers.map((info) => ({ info, refusedAt: undefined as number | undefined }));
  const pending: { info: W; refusedAt: number | undefined }[] = [];
  const made: string[] = [];
  let most = 0;
  const running = () => workers.filter((w) => w.live).length;
  const p: PlaceAgain = new PlaceAgain({
    sessions: () => workers,
    machine: () => machine,
    machines: () => [machine],
    isLive: (id: string) => !!workers.find((w) => w.id === id)?.live,
    online: () => true,
    unityHolders: () => [],
    workOver: () => undefined,
    keepLive: () => undefined,
    queued: (id: string) => queue.some((q) => q.info.id === id),
    stopLive: () => undefined,
    stopEditor: async () => undefined,
    switchBranch: async () => ({ notes: [] }),
    save: () => undefined,
    saveMachine: () => undefined,
    note: () => undefined,
    drain: () => drain(),
    now: () => now,
    agentOnly: () => true,
    seats: () => 2,
    light: () => true,
    makeLight: async () => {
      const sb = folder(`agent${machine.sandboxes!.length + 1}`);
      machine.sandboxes!.push(sb);
      made.push(sb.id);
      return sb;
    },
    agentsFull: (_m: Machine, coming: number) => (running() + pending.length + coming >= o.cap ? `${o.cap} places taken` : undefined),
    waiting: () => queue,
    startPending: () => pending.length > 0,
    disk: () => (o.freeGB === undefined ? undefined : { freeBytes: o.freeGB * GB, warnGB: o.warnGB ?? 15 }),
  } as unknown as ConstructorParameters<typeof PlaceAgain>[0]);
  const why = new Map<string, string>();
  function drain() {
    for (const q of [...queue]) {
      const w = p.answer(q.info) ?? (running() + pending.length >= o.cap ? 'full' : undefined);
      if (w) {
        why.set(q.info.id, w);
        continue;
      }
      queue.splice(queue.indexOf(q), 1);
      pending.push({ info: q.info as W, refusedAt: undefined });
      setImmediate(report);
    }
    const waiting = queue.filter((q) => q.info.lightMadeAtTurn === q.info.turns).length;
    most = Math.max(most, waiting);
  }
  /** The daemon answers the oldest start sent to it. */
  function report() {
    const s = pending.shift()!;
    if (daemonFree > 0) {
      daemonFree--;
      s.info.live = true;
      if (p.startTaken('pc')) drain();
    } else {
      queue.unshift({ info: s.info, refusedAt: now });
    }
  }
  const settle = async () => {
    for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r));
  };
  return { p, machine, made, why, drain, settle, running, most: () => most, free: (n: number) => (daemonFree += n), later: (ms: number) => (now += ms), queue };
}
const many = (n: number) => Array.from({ length: n }, (_, i) => stopped(`w${i + 1}`));

test('w11604: a hold lifted with 25 stopped workers and 5 places makes 5 folders, one for each worker that starts', async () => {
  const c = computer(many(25), { cap: 5 });
  c.drain();
  await c.settle();
  assert.equal(c.running(), 5);
  assert.equal(c.made.length, 5);
  assert.match(c.why.get('w9')!, /^waiting for an agent place before its light agent folder is made/);
  for (let i = 0; i < 10; i++) c.drain();
  await c.settle();
  assert.equal(c.made.length, 5, 'the queue asked again makes no more');
});

test('w11604: a daemon that refuses starts the portal had room for (the other project\'s agents) gets one folder, not one per worker', async () => {
  const c = computer(many(25), { cap: 5, daemonFree: 0 });
  for (let i = 0; i < 20; i++) {
    c.drain();
    await c.settle();
    c.later(60_000);
  }
  assert.equal(c.made.length, 1);
  c.free(2);
  for (let i = 0; i < 4; i++) {
    c.drain();
    await c.settle();
  }
  assert.equal(c.running(), 2);
  assert.ok(c.made.length <= 3, `the two that run and at most one that waits: ${c.made.length}`);
});

test('w11604: a refused start older than the queue\'s retries no longer holds others up, and still takes a place', async () => {
  const stuck = stopped('stuck', { placeReleased: undefined, machineSandbox: 'agent1', lightMadeAtTurn: 3 });
  const other = stopped('other');
  const c = computer([stuck, other], { cap: 2, sandboxes: [folder('agent1', ['stuck'])] });
  c.queue[0].refusedAt = NOW;
  assert.match(c.p.answer(other)!, /refused to start stuck a moment ago/);
  c.later(REFUSED_START_MS);
  assert.match(c.p.answer(other)!, /new light agent folder on pc/);
  const full = computer([stuck, other], { cap: 1, sandboxes: [folder('agent1', ['stuck'])] });
  other.placeReleased = { at: '2026-12-26T12:00:00Z', sandbox: 'x', branch: '', why: 'x' };
  assert.match(full.p.answer(other)!, /1 places taken/);
});

test('w11604: a folder that does not fit above the disk warning line is not made; a worker whose own folder stands resumes', async () => {
  const own = stopped('own', { machineSandbox: 'agent1', placeReleased: { at: '2026-12-26T12:00:00Z', sandbox: 'agent1', branch: '', why: 'it waited' } });
  const none = stopped('none');
  const c = computer([own, none], { cap: 5, sandboxes: [folder('agent1', ['own'])], freeGB: 15 + LIGHT_FOLDER_GB - 1 });
  const why = c.p.answer(none)!;
  assert.match(why, /^waiting for disk space before its light agent folder is made: pc has 15\.0 GB free, .* warning line of 15 GB$/);
  assert.doesNotMatch(why, ROOM_WAIT, 'its work is on this computer: no reason to move it');
  assert.equal(c.p.answer(own), undefined);
  assert.equal(own.machineSandbox, 'agent1');
  assert.deepEqual(c.made, []);
  const roomy = computer([stopped('none')], { cap: 5, freeGB: 15 + LIGHT_FOLDER_GB });
  roomy.drain();
  await roomy.settle();
  assert.equal(roomy.made.length, 1);
});

test('w11605: a new light folder needs 1 GB on Linux and macOS, and a full copy of the caches on Windows or an unknown computer', () => {
  const refusal = (platform: Machine['platform'], freeGB: number) => {
    const none = stopped('none');
    return computer([none], { cap: 5, freeGB: 15 + freeGB, platform }).p.answer(none);
  };
  for (const platform of ['linux', 'darwin'] as const) assert.match(refusal(platform, LIGHT_FOLDER_GB)!, /^being placed in a new light agent folder/, platform);
  assert.match(refusal('win32', LIGHT_FOLDER_GB)!, /a new folder needs 3 GB above its warning line/);
  assert.match(refusal('win32', LIGHT_FOLDER_COPY_GB)!, /^being placed in a new light agent folder/);
  assert.equal(lightFolderGB({ platform: undefined }), LIGHT_FOLDER_COPY_GB);
});
