// w6873, lothsahn: "Please update ff factory so it can run updates on paused clients. It just shouldn't dispatch work items."
// A machine's tray pause (w1532) holds its work (Agents.placement() names it in hold: no new worker, no resume, no move) and
// nothing else. An audit found every update path already ignores it, and the live record agrees: on 2026-11-28 at 16:30:35-07:00
// LothLaptop, still paused by hand, was sent "update over its link to 3a9e6c927796 ... job c43d1cd9" and finished at 16:31:44;
// it was unpaused only at 16:44:14. These tests keep it so: the rollout after a verified deploy and machine_update reach a paused,
// online machine over its link and leave its pause as it was, and the pause still stops work placement. Nobody adds a pause
// check to the update path later without failing here (docs/machines.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager, RESUME_DELAY_MS, adoptLayout } from './machines.ts';
import { MachineRollout, VERIFIED_FILE, timedRunText, type RolloutHost } from './machineRollout.ts';
import { PROTOCOL_VERSION, type LinkUpdateReport } from './machineProtocol.ts';
import { OPS_ID, OpsWorker } from './opsWorker.ts';
import { holdReason, pickComputer, roomNow, type Computer } from './placement.ts';
import { pauseHolds } from './machinePause.ts';
import { BEN, T0, putRequests, twoComputers } from './orchestratorsTestKit.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { tmpDir } from './testTmp.ts';
import type { Config } from './config.ts';
import type { MachinePause, SessionInfo } from '../shared/types.ts';

const NEW = 'c5a93e060aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OLD = '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const GUARD = 'w6873: updates reach a paused machine; pause only stops work dispatch (docs/machines.md)';

// LothLaptop's pause as its daemon reports it: set by hand at its tray (the live case), and never lifted by an update.
const BY_HAND: MachinePause = { paused: true, reason: 'manual', detail: 'paused by hand', since: '2026-11-11T20:00:00.000Z' };

/** A real MachineManager with two worker root installs, each connected and said hello over its link (selfUpdate 1). */
function world(t: { after: (fn: () => unknown) => void }, paused: Record<string, MachinePause | undefined>) {
  // The resume pass a hello schedules runs after this file's last test.
  RESUME_DELAY_MS.value = 600_000;
  const dir = tmpDir('ffsb-w6873-');
  const cfg = { dataDir: dir, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  mm.portalHead = NEW;
  const roots: Record<string, { root: string; platform: 'win32' | 'darwin' }> = { lothlaptop: { root: 'V:\\ffw', platform: 'win32' }, m3: { root: '/Users/ben/ffw', platform: 'darwin' } };
  const handlers = new Map<string, (data: string) => void>();
  const layout = (id: string) => ({ root: roots[id].root, appDir: path.join(roots[id].root, 'daemon'), repoPath: path.join(roots[id].root, 'repo'), sandboxes: null, ssh: true });
  /** The daemon's hello on its current connection: what a real one sends at connect and again after it updated itself. */
  const hello = (id: string, daemon: string) =>
    handlers.get(id)!(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, info: { daemon, platform: roots[id].platform }, home: dir, live: [], selfUpdate: 1, layout: layout(id), ...(paused[id] ? { pause: paused[id] } : {}) }));
  for (const id of Object.keys(roots)) {
    const { machine } = mm.register({ id, host: id, purpose: 'x', status: 'ready', repoPath: dir, home: dir, portalUrl: 'http://127.0.0.1:1', platform: roots[id].platform });
    adoptLayout(machine, layout(id));
    store.putMachine(machine);
    const ws = { on: (ev: string, fn: (data: string) => void) => void (ev === 'message' && handlers.set(id, fn)), send: () => undefined, close: () => undefined, ping: () => undefined, terminate: () => undefined, readyState: 1 };
    mm.attach(id, ws as never);
    hello(id, OLD.slice(0, 7));
  }
  t.after(async () => {
    RESUME_DELAY_MS.value = 3000;
    store.flush();
    await store.saved();
  });
  return { dir, store, sessions, mm, hello, roots };
}

const connected = (mm: MachineManager, id: string) => ({ online: mm.isOnline(id), hello: mm.hasHello(id), link: mm.canLink(id) });

test('w6873: the rollout after a verified deploy updates a paused, online machine over its link, and it stays paused; an unpaused one is treated the same', async (t) => {
  const { store, mm, hello } = world(t, { lothlaptop: BY_HAND });
  assert.deepEqual(connected(mm, 'lothlaptop'), { online: true, hello: true, link: true });
  assert.deepEqual(connected(mm, 'm3'), { online: true, hello: true, link: true });
  assert.equal(store.machines.get('lothlaptop')!.pause?.paused, true, 'the hello carried its tray pause');
  assert.equal(store.machines.get('lothlaptop')!.pause?.reason, 'manual');
  assert.ok(!store.machines.get('m3')!.pause?.paused);
  assert.match(pauseHolds(store.machines.values()).lothlaptop, /^paused from its tray app: paused by hand/, 'its work is held');

  // The host as server/agents.ts wires it from the real manager, except the update job itself: recorded, and the daemon says hello again on the new commit.
  const linkCalls: { id: string; form: string; commit: string }[] = [];
  const sshCalls: string[] = [];
  const told: string[] = [];
  const rollDir = tmpDir('ffsb-w6873-rollout-');
  let clock = Date.parse('2026-11-28T23:30:00Z');
  const host: RolloutHost = {
    machines: () => mm.list().map((m) => ({ id: m.id, root: m.root, platform: m.platform, target: m.ssh ? `${m.ssh.user}@${m.ssh.host}` : m.host, local: m.local })),
    online: (id) => mm.isOnline(id),
    hello: (id) => mm.hasHello(id),
    daemon: (id) => mm.daemonOf(id),
    outdated: (id) => mm.outdated(id),
    agents: () => [],
    liveAtHello: (id, since) => mm.liveAtHello(id, since),
    ssh: async (target) => {
      sshCalls.push(target);
      throw new Error('no ssh in this test');
    },
    link: (id) => mm.canLink(id),
    linkProblem: (id) => mm.sshProblem(id),
    noSsh: (id) => !!mm.noSshProblem(id),
    linkUpdate: async (id, form, commit): Promise<LinkUpdateReport> => {
      linkCalls.push({ id, form, commit });
      hello(id, commit.slice(0, 7));
      return { id: 'c43d1cd9', form, commit, ok: true, exit: 0, log: '', at: '', before: OLD.slice(0, 7), after: commit.slice(0, 7) };
    },
    tell: (_person, text) => void told.push(text),
    requesterOf: () => undefined,
    timedRun: (id) => timedRunText(mm.statsOf(id)?.bench, Date.parse(mm.statsOf(id)?.at ?? '')),
    diskRoom: (id) => mm.diskRoom(id),
  };
  const rollout = new MachineRollout({ host, dataDir: rollDir, enabled: () => true, tools: () => false, now: () => clock, sleep: async (ms) => void (clock += ms), limits: { settleMs: 10_000, graceMs: 10 * 60_000 } });
  t.after(() => rollout.close());
  fs.writeFileSync(path.join(rollDir, VERIFIED_FILE), JSON.stringify({ sha: NEW, previous: OLD, at: new Date(clock).toISOString() }));
  await rollout.tick();

  assert.deepEqual(sshCalls, [], 'no ssh');
  assert.deepEqual(linkCalls.map((c) => [c.id, c.form, c.commit]), [['lothlaptop', 'update', NEW], ['m3', 'update', NEW]], GUARD);
  for (const id of ['lothlaptop', 'm3']) {
    assert.equal(rollout.state.machines[id].status, 'ok', `${id}: ${JSON.stringify(rollout.state.machines[id])}`);
    assert.equal(mm.daemonOf(id), NEW.slice(0, 7), `${id} says hello on the new commit`);
  }
  assert.match(told.join('\n'), /- lothlaptop: updated\./);
  assert.match(told.join('\n'), /- m3: updated\./);
  // The update changed nothing about the pause: the machine is still held, the other still takes work.
  assert.equal(store.machines.get('lothlaptop')!.pause?.paused, true, 'still paused after its update');
  assert.equal(store.machines.get('lothlaptop')!.pause?.reason, 'manual');
  assert.ok(!store.machines.get('m3')!.pause?.paused);
  assert.deepEqual(Object.keys(pauseHolds(store.machines.values())), ['lothlaptop']);
});

test('w6873: machine_update of a paused, online machine goes over its link, is not refused, and leaves it paused', async (t) => {
  setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);
  const { dir, store, sessions, mm } = world(t, { lothlaptop: BY_HAND });
  const linkCalls: string[] = [];
  const told: string[] = [];
  const ops = new OpsWorker({
    sessions,
    store,
    options: () => ({}),
    tellOrchestrator: (_person, text) => void told.push(text),
    personTurn: () => false,
    file: path.join(dir, 'ops-worker.json'),
    workProblem: () => undefined,
    machine: (id) => {
      const m = store.machines.get(id);
      return m ? { id: m.id, root: m.root, platform: m.platform, target: m.ssh ? `${m.ssh.user}@${m.ssh.host}` : m.host, local: m.local } : undefined;
    },
    ownRequestProblem: () => undefined,
    // As server/agents.ts wires them, the update job itself recorded.
    linkUpdate: (id) =>
      mm.canLink(id)
        ? (linkCalls.push(id), Promise.resolve({ id: 'c43d1cd9', form: 'update', commit: NEW, ok: true, exit: 0, log: '', at: '', before: OLD.slice(0, 7), after: NEW.slice(0, 7) } satisfies LinkUpdateReport))
        : undefined,
    linkProblem: (id) => mm.sshProblem(id),
  });
  t.after(() => ops.close());
  const ben = { id: 'be', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: { userId: 'ben', displayName: 'Ben' } } as SessionInfo;
  assert.equal(store.machines.get('lothlaptop')!.pause?.paused, true);
  const answer = ops.machineInstall(ben, { machine: 'lothlaptop', workId: 'w6873' });
  assert.match(answer, /^Updating lothlaptop's worker install over its daemon's own link/, GUARD);
  assert.deepEqual(linkCalls, ['lothlaptop']);
  for (let i = 0; i < 50 && !told.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(told[0] ?? '', /^\[machine update for w6873\] lothlaptop updated over its daemon's link\./);
  assert.equal(store.machines.get('lothlaptop')!.pause?.paused, true, 'still paused after the update');
  assert.equal(store.readTranscript(OPS_ID, 20).filter((e) => e.kind === 'user').length, 0, 'no worker job, no ssh');
});

test('w6873: a paused machine still holds work: never picked, named in the room and in its hold', () => {
  const holds = pauseHolds([{ id: 'pc', pause: BY_HAND }, { id: 'beast' }], Date.parse('2026-11-28T23:30:00Z'));
  assert.deepEqual(Object.keys(holds), ['pc']);
  assert.match(holds.pc, /^paused from its tray app: paused by hand .*\(w1532\); it runs again only on its tray's Unpause$/);
  const comp = (id: string): Computer => ({ id, live: 0, midTurn: 0, maxAgents: 10, freeSandboxes: 3, sandboxes: 3, maxSandboxes: 6, memTotalBytes: 64e9, memUsedBytes: 8e9, online: true }) as unknown as Computer;
  const places = [comp('pc'), comp('beast')];
  for (const prefer of ['pc', 'beast']) assert.equal(pickComputer(places, prefer, { hold: holds })?.pick.id, 'beast', `${prefer} preferred: pc is never picked while paused`);
  assert.deepEqual(roomNow(places, { hold: holds }).held.map((h) => h.id), ['pc']);
  assert.match(holdReason('pc', { hold: holds })!, /^pc is paused from its tray app: paused by hand/);
  assert.equal(holdReason('beast', { hold: holds }), undefined);
});

test('w6873: placement() holds a paused computer and the dispatcher refuses a start there; the other computer starts', async (t) => {
  const env = await twoComputers(t);
  const { store, agents, call, dispatcher } = env;
  putRequests(store, [{ id: 'w8', by: BEN, status: 'queued', queuedFor: { at: T0 } }, { id: 'w9', by: BEN, status: 'queued', queuedFor: { at: T0 } }]);
  assert.equal(agents.placement().hold?.pc, undefined, 'not paused: not held');
  store.putMachine({ ...store.machines.get('pc')!, pause: { ...BY_HAND, at: T0 } });
  assert.match(agents.placement().hold?.pc ?? '', /^paused from its tray app: paused by hand/);
  assert.equal(agents.placement().hold?.beast, undefined);
  const no = await call(dispatcher().info, 'start_agent', { work_id: 'w8', prompt: 'Fix it.', title: 'fix', sandbox: 'pc/alpha' });
  assert.equal(no.isError, true, no.text);
  assert.match(no.text, /^ERROR: pc \(paused \d+ min\) is paused; unavailable: no new work goes there\./);
  assert.deepEqual(store.work.get('w8')!.sessionIds, []);
  const ok = await call(dispatcher().info, 'start_agent', { work_id: 'w9', prompt: 'Fix it.', title: 'fix', sandbox: 'beast/slot1' });
  assert.ok(!ok.isError, ok.text);
});

/** The source with comments blanked, so a word in a note ("a paused machine") is not a read. */
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
const PAUSE_READ = /\bpause[ds]?\b|\bplacement\b|\bhold\s*\(|\bpauseHolds?\b|\bMachinePause\b/i;

test('w6873 guard: the rollout and the host it is wired with read no pause, placement or hold', () => {
  const rollout = code(fs.readFileSync(path.join(import.meta.dirname, 'machineRollout.ts'), 'utf8'));
  const hit = rollout.split('\n').map((l, i) => ({ l, n: i + 1 })).filter((x) => PAUSE_READ.test(x.l));
  assert.deepEqual(hit, [], `${GUARD}: server/machineRollout.ts`);

  const agents = fs.readFileSync(path.join(import.meta.dirname, 'agents.ts'), 'utf8');
  const from = agents.indexOf('new MachineRollout(');
  const to = agents.indexOf('this.standing =', from);
  assert.ok(from > 0 && to > from, 'server/agents.ts still builds its MachineRollout before this.standing');
  const wired = code(agents.slice(from, to));
  const wiredHit = wired.split('\n').filter((l) => PAUSE_READ.test(l));
  assert.deepEqual(wiredHit, [], `${GUARD}: the host server/agents.ts gives MachineRollout`);

  // The same for the machine_update path in the ops worker (machineInstall) and the manager's link update and its link gate.
  const ops = code(fs.readFileSync(path.join(import.meta.dirname, 'opsWorker.ts'), 'utf8'));
  const at = ops.indexOf('  machineInstall(');
  const install = ops.slice(at, ops.indexOf('\n  /**', at));
  assert.ok(install.length > 500, 'machineInstall found');
  assert.deepEqual(install.split('\n').filter((l) => PAUSE_READ.test(l)), [], `${GUARD}: OpsWorker.machineInstall`);
  const machines = code(fs.readFileSync(path.join(import.meta.dirname, 'machines.ts'), 'utf8'));
  const gate = machines.slice(machines.indexOf('  canLink(id: string)'), machines.indexOf('  canLink(id: string)') + 400);
  assert.ok(gate.includes('selfUpdate'), 'canLink found');
  assert.ok(!PAUSE_READ.test(gate), `${GUARD}: MachineManager.canLink`);
});
