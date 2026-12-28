// w5924: light agent folders, agent-only work's own folder in place of a game sandbox: the daemon's store (made, listed,
// deleted, a delete refused over unpushed work), how the portal counts them apart from game sandboxes, the Capacity
// block's line, and placing again (a stopped agent-only worker in a game sandbox moves to one; one in its own folder
// resumes there; an empty folder whose work is over is deleted, one with unpushed work kept).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RETIRED_HELD, lightCapConfigError, lightCapOf, lightPlacedOf, type LightCapMode } from './lightCap.ts';
import { SWEEP_WAITS, splitFolderState } from '../shared/folderState.ts';
import { LIGHT_DIR, LightFolders, bareRemote, isLightId, isNetworkRemote, lightName, looseFiles, onlyHere, processesIn, reposIn, scanRepos, unsavedWork, type GitRun } from '../machine/lightFolders.ts';
import { limitDownload } from './gitLimits.ts';
import { gameSandboxes, isLight, lightFolders, lightUseText } from '../shared/sandboxKind.ts';
import { capacityLines, hasRoomFor, type Computer } from './placement.ts';
import { pinnedOps } from './fsLink.ts';
import { LIGHT_GRACE_MS, LIGHT_SOON_MS, PlaceAgain, type PlaceAgainDeps, leftLightFolder, movedNote } from './placeAgain.ts';
import { ROOM_WAIT } from './resumeMove.ts';
import type { Machine, MachineSandbox, SessionInfo } from '../shared/types.ts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { run } from './proc.ts';
import { procPlaces } from './procPlaces.ts';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Daemon } from '../machine/daemon.ts';
import { until, repos, deps, FakeAgent, PROBES } from './machineSandboxesTestKit.ts';
import type { Config } from './config.ts';
import { noLightFolderRefusal } from './agents.ts';

const NOW = Date.parse('2026-11-26T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;
const GB = 1024 ** 3;

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'w5924-'));

test('w5924: light folder ids and names: agent1, agent2, ...; the first free one', () => {
  assert.equal(lightName([]), 'agent1');
  assert.equal(lightName(['agent1', 'agent3']), 'agent2');
  assert.ok(isLightId('agent12'));
  assert.ok(!isLightId('slot1'), 'a game sandbox is not a light folder');
  assert.ok(!isLightId('agent1/../slot1'), 'no path in an id');
  assert.ok(!isLightId(undefined));
});

test('w5924: the daemon store makes, lists and deletes light folders inside the sandbox root, nowhere else', async () => {
  const root = tmp();
  try {
    const lf = new LightFolders({ root: () => root, git: async () => ({ code: 0, stdout: '', stderr: '' }) });
    assert.equal(lf.dir(), path.join(root, LIGHT_DIR));
    assert.deepEqual(lf.list(), [], 'none before the first is made');
    assert.match(lf.create('agent1'), /^Made light folder agent1/);
    assert.match(lf.create('agent1'), /is there already; kept as it is/, 'idempotent');
    lf.create('agent2');
    const list = lf.list();
    assert.deepEqual(
      list.map((s) => [s.id, s.kind, s.status, s.unity.state, s.path]),
      [
        ['agent1', 'light', 'ready', 'stopped', path.join(root, LIGHT_DIR, 'agent1')],
        ['agent2', 'light', 'ready', 'stopped', path.join(root, LIGHT_DIR, 'agent2')],
      ],
    );
    assert.throws(() => lf.create('slot1'), /not a light folder id/);
    assert.throws(() => lf.create('../escape'), /not a light folder id/);
    assert.match(await lf.remove('agent2'), /^Deleted light folder agent2/);
    assert.ok(!fs.existsSync(path.join(root, LIGHT_DIR, 'agent2')));
    assert.match(await lf.remove('agent9'), /nothing to delete/);
    assert.deepEqual(new LightFolders({ root: () => undefined }).list(), [], 'no sandbox root: no light folders');
    assert.throws(() => new LightFolders({ root: () => undefined }).create('agent1'), /no sandbox_root/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w5924: a light folder whose clone holds unpushed commits, uncommitted files or a stash is never deleted (force aside)', async () => {
  const root = tmp();
  try {
    const repo = path.join(root, LIGHT_DIR, 'agent1', 'ff-factory');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, LIGHT_DIR, 'agent1', 'node_modules', 'x', 'y', '.git'), { recursive: true });
    assert.deepEqual(reposIn(path.join(root, LIGHT_DIR, 'agent1')), [repo], 'node_modules is never walked past one level (w6031)');
    // w6031 (the w6027 review): a clone 4 levels down, or one named like a build cache, is found too; deeper is unsure.
    const a3 = path.join(root, LIGHT_DIR, 'agent3');
    const deep = path.join(a3, 'a', 'b', 'c', 'd');
    const build = path.join(a3, 'build');
    for (const r of [deep, build]) fs.mkdirSync(path.join(r, '.git'), { recursive: true });
    fs.writeFileSync(path.join(a3, 'a', 'b', 'c', 'note.txt'), 'x');
    fs.mkdirSync(path.join(a3, 'a', 'b', 'c', 'files'), { recursive: true });
    fs.writeFileSync(path.join(a3, 'a', 'b', 'c', 'files', 'f.txt'), 'x');
    fs.mkdirSync(path.join(a3, 'x', 'y', 'z', 'w', 'v', 'repo', '.git'), { recursive: true });
    fs.mkdirSync(path.join(a3, 'node_modules', 'pkg', 'lib'), { recursive: true });
    // w6031 (the w6046 review): a clone directly inside a cache (build/ffr) is found; deeper in a cache is not walked.
    const inCache = path.join(a3, 'target', 'ffr');
    fs.mkdirSync(path.join(inCache, '.git'), { recursive: true });
    fs.mkdirSync(path.join(a3, 'target', 'debug', 'deps', 'x', '.git'), { recursive: true });
    const scan = scanRepos(a3);
    assert.deepEqual([...scan.repos].sort(), [build, deep, inCache].sort(), 'the clone 4 levels down, the one named build and target/ffr');
    assert.deepEqual(scan.unsure, [path.join(a3, 'x', 'y', 'z', 'w')], 'past the depth with folders inside: unsure; a folder of files only is not');
    // As git answers in a clone with no commit yet.
    const none: GitRun = async (_cwd, args) => ({ code: args[0] !== 'rev-parse' ? 0 : args.includes('--quiet') ? 1 : 128, stdout: '', stderr: '' });
    assert.deepEqual(await unsavedWork(a3, none), [`${path.join('x', 'y', 'z', 'w')}: could not be searched to the end for clones (too deep or unreadable)`]);
    await assert.rejects(new LightFolders({ root: () => root, git: none }).remove('agent3'), /delete refused: light folder agent3/, 'unsure: never deleted');
    assert.ok(fs.existsSync(deep));
    assert.deepEqual(scanRepos(path.join(root, 'gone')), { repos: [], unsure: [] }, 'a folder that is gone holds nothing');
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const locked = path.join(root, LIGHT_DIR, 'agent4', 'locked');
      fs.mkdirSync(locked, { recursive: true });
      fs.chmodSync(locked, 0o000);
      try {
        assert.deepEqual(scanRepos(path.join(root, LIGHT_DIR, 'agent4')).unsure, [locked], 'a folder it cannot read is unsure');
      } finally {
        fs.chmodSync(locked, 0o755);
      }
    }
    const answers: Record<string, string> = { status: ' M a.ts\0?? b.ts\0', 'rev-parse': `${'a'.repeat(40)}\n`, 'rev-list': '1\n', stash: 'stash@{0}: x\n' };
    const git: GitRun = async (_cwd, args) => ({ code: 0, stdout: answers[args[0]] ?? '', stderr: '' });
    assert.deepEqual(await unsavedWork(path.join(root, LIGHT_DIR, 'agent1'), git), ['ff-factory: 2 uncommitted or untracked file(s), 1 commit(s) its remotes do not have now, 1 stash entr(ies)']);
    const lf = new LightFolders({ root: () => root, git });
    await assert.rejects(lf.remove('agent1'), /delete refused: light folder agent1 holds work its remotes lack \(ff-factory: 2 uncommitted.*\); nothing was deleted/);
    assert.ok(fs.existsSync(repo), 'kept whole');
    const broken: GitRun = async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' });
    await assert.rejects(new LightFolders({ root: () => root, git: broken }).remove('agent1'), /git could not read it \(fatal: not a git repository\)/, 'a repo git cannot read counts as unsaved');
    assert.match(await new LightFolders({ root: () => root, git: none }).remove('agent1'), /^Deleted/, 'pushed and clean: deleted');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const sandbox = (id: string, over: Partial<MachineSandbox> = {}): MachineSandbox => ({
  id,
  branch: `sandbox/${id}`,
  base: 'origin/master',
  path: `/sb/${id}`,
  purpose: id,
  status: 'ready',
  createdAt: iso(NOW - 86_400_000),
  unity: { state: 'stopped' },
  sessionIds: [],
  git: { branch: `feature/${id}`, dirty: 0, untracked: 0, at: iso(NOW - MIN) },
  ...over,
});
const light = (id: string, over: Partial<MachineSandbox> = {}): MachineSandbox => ({ ...sandbox(id), kind: 'light', branch: '', base: '', path: `/sb/agent-work/${id}`, git: undefined, ...over });

test('w7018: start_agent with machine alone where the daemon makes no light folders says so, and names a free sandbox and the computers that do', () => {
  // 2026-11-29: lothdesktop's older daemon refused it as "runs workers in sandboxes only" while the same call worked on beast.
  const old = noLightFolderRefusal('lothdesktop', true, ['lothdesktop/slot2', 'lothdesktop/slot5'], ['beast', 'm5'], 'w7001');
  assert.match(old, /^start_agent with machine "lothdesktop" alone for w7001 needs a new light agent folder there, and lothdesktop's daemon makes no light agent folders yet/);
  assert.match(old, /name a FREE sandbox there \(sandbox "lothdesktop\/slot2"; free: lothdesktop\/slot2, lothdesktop\/slot5\), or start it with machine "beast", "m5"/);
  assert.doesNotMatch(old, /sandboxes only/);
  const off = noLightFolderRefusal('lothlaptop', false, [], []);
  assert.equal(off, 'start_agent with machine "lothlaptop" alone needs a new light agent folder there, and lothlaptop is offline, so no light agent folder can be made there: name a sandbox there once one is FREE (none is now).');
});

test('w5924: light folders are counted apart from game sandboxes, and said so', () => {
  const list = [sandbox('slot1'), light('agent1'), sandbox('slot2'), light('agent2')];
  assert.deepEqual(gameSandboxes(list).map((s) => s.id), ['slot1', 'slot2']);
  assert.deepEqual(lightFolders(list).map((s) => s.id), ['agent1', 'agent2']);
  assert.ok(isLight(light('agent1')) && !isLight(sandbox('slot1')) && !isLight(undefined));
  assert.match(lightUseText([true, false], true), /^2 \(1 in use, 1 free\); a new one is made for each agent-only start/);
  assert.match(lightUseText([], true), /^none now; /);
  assert.match(lightUseText([], false), /makes no new ones/);
});

test('w5924: a computer whose game sandboxes are all full but with an agent slot free takes agent-only work, and the Capacity block says so', () => {
  const full: Computer = { id: 'lothdesktop', online: true, live: 4, midTurn: 2, maxAgents: 8, sandboxes: 4, maxSandboxes: 4, freeSandboxes: 0, memUsedBytes: 30 * GB, memTotalBytes: 64 * GB, editors: 2, maxEditors: 3, light: { folders: 2, inUse: 1 } };
  assert.equal(hasRoomFor(full, 'game'), false, 'no game sandbox free, none to make');
  assert.equal(hasRoomFor(full, 'agent'), true, 'light folders: the agent cap alone (agentSeats unset)');
  const line = capacityLines([full]).find((l) => l.startsWith('- lothdesktop'))!;
  assert.match(line, /agent slot: free \(2 of 8 mid-turn\)/);
  assert.match(line, /; light folders: 1 free of 2, a new one made per agent-only start$/);
  // At the agent cap: no room for agent work either.
  assert.equal(hasRoomFor({ ...full, midTurn: 8 }, 'agent'), false);
});

const worker = (id: string, over: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  kind: 'worker',
  machineId: 'pc',
  machineSandbox: 'slot1',
  title: id,
  status: 'stopped',
  permissionMode: 'default',
  createdAt: iso(NOW - 3600 * 1000),
  lastActivityAt: iso(NOW - 20 * MIN),
  turns: 3,
  costUsd: 1,
  pendingPermissions: [],
  ...over,
});

function kit(sessions: SessionInfo[], sandboxes: MachineSandbox[], o: { split?: (s: SessionInfo) => boolean; daemonUpdating?: (id: string) => boolean; isLive?: (id: string) => boolean; stopLive?: (id: string, why: string, folder?: boolean) => void; keepLive?: (id: string) => string | undefined; queuedSince?: (id: string) => number | undefined; agentsFull?: (m: Machine, coming: number) => string | undefined; workOver?: (s: SessionInfo) => string | undefined; dropLight?: PlaceAgainDeps['dropLight']; light?: boolean; pairHold?: () => string | undefined; liveHold?: () => string | undefined; lightCap?: () => { mode: LightCapMode; cap: number; early?: LightCapMode; loose?: LightCapMode } | undefined; retireLight?: PlaceAgainDeps['retireLight']; now?: () => number; lightSweepLeft?: () => unknown; agentOnly?: boolean; switched?: string[] } = {}) {
  const machine = { id: 'pc', online: true, sandboxes } as unknown as Machine;
  const made: string[] = [];
  const notes: string[] = [];
  const reports: string[] = [];
  let drained = 0;
  const p = new PlaceAgain({
    sessions: () => sessions,
    machine: () => machine,
    machines: () => [machine],
    isLive: o.isLive ?? (() => false),
    online: () => true,
    unityHolders: () => [],
    workOver: o.workOver ?? (() => undefined),
    keepLive: o.keepLive ?? (() => undefined),
    queued: () => true,
    stopLive: o.stopLive ?? (() => undefined),
    queuedSince: o.queuedSince,
    agentsFull: o.agentsFull,
    stopEditor: async () => undefined,
    switchBranch: async (_m: string, branch: string, sb: string) => (o.switched?.push(`${sb}:${branch}`), { notes: [] }),
    save: () => undefined,
    saveMachine: () => undefined,
    note: (_id, text) => void notes.push(text),
    report: (text) => void reports.push(text),
    drain: () => void drained++,
    now: o.now ?? (() => NOW),
    lightCap: o.lightCap,
    retireLight: o.retireLight,
    pairHold: o.pairHold,
    liveHold: o.liveHold,
    agentOnly: () => o.agentOnly ?? true,
    seats: () => 2,
    light: () => o.light ?? true,
    makeLight: async (_m, why) => {
      const sb = light(`agent${sandboxes.filter(isLight).length + 1}`, { createdAt: iso(NOW) });
      sandboxes.push(sb);
      made.push(`${sb.id}: ${why}`);
      return sb;
    },
    ...(o.dropLight ? { dropLight: o.dropLight } : {}),
    ...(o.lightSweepLeft ? { lightSweepLeft: o.lightSweepLeft } : {}),
    ...(o.split ? { split: o.split } : {}),
    ...(o.daemonUpdating ? { daemonUpdating: o.daemonUpdating } : {}),
  });
  return { p, machine, made, notes, reports, drained: () => drained };
}

test('w5924: an agent-only worker stopped in a game sandbox moves to a new light folder when it next resumes; its branch there is untouched', async () => {
  const w = worker('w1', { machineSandbox: 'slot1' });
  const k = kit([w], [sandbox('slot1', { sessionIds: ['w1'] })]);
  assert.match(k.p.answer(w) ?? '', /being placed in a new light agent folder on pc/);
  assert.match(k.p.answer(w) ?? '', /being placed again in pc\/a new light folder/, 'once');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.machineSandbox, 'agent1');
  assert.equal(w.placeReleased, undefined);
  assert.deepEqual(w.movedFrom && [w.movedFrom.sandbox, w.movedFrom.light, w.movedFrom.branch], ['slot1', true, 'feature/slot1']);
  assert.deepEqual(k.machine.sandboxes!.map((s) => [s.id, s.sessionIds]), [['slot1', []], ['agent1', ['w1']]]);
  assert.match(k.notes.at(-1) ?? '', /Placed again in its own light agent folder pc\/agent1 .*it was in pc\/slot1, whose branch feature\/slot1 is untouched/);
  assert.equal(k.drained(), 1);
  const said = movedNote({ id: 'pc' }, w.movedFrom!, { id: 'agent1', path: '/sb/agent-work/agent1' });
  assert.match(said, /you now work in a light agent folder of your own, pc\/agent1/);
  assert.match(said, /Your temp folder \(\$TMPDIR\) and the clones in it are as you left them/);
  // Back in its own light folder, it resumes there, nothing made.
  w.placeReleased = { at: iso(NOW), sandbox: 'agent1', branch: '', why: 'far' };
  assert.equal(k.p.answer(w), undefined);
  assert.equal(w.machineSandbox, 'agent1');
  assert.equal(k.made.length, 1);
});

test('w5924: nothing moves while the worker runs or holds a permission, or where its daemon makes no light folders; game work never moves', () => {
  const running = worker('r', { status: 'running' });
  const asking = worker('a', { pendingPermissions: [{ id: 'p1' } as never] });
  const k = kit([running, asking], [sandbox('slot1', { sessionIds: ['r', 'a'] })]);
  assert.equal(k.p.answer(running), undefined);
  assert.equal(k.p.answer(asking), undefined);
  assert.equal(running.placeReleased ?? asking.placeReleased, undefined);
  const old = worker('o');
  const noLight = kit([old], [sandbox('slot1', { sessionIds: ['o'] })], { light: false });
  assert.equal(noLight.p.answer(old), undefined, 'an old daemon: it resumes in its game sandbox, as before');
  assert.equal(old.machineSandbox, 'slot1');
  // A new worker's first turn starts where start_agent put it (extra_agent beside another worker): it is not moved.
  const fresh = worker('f', { turns: 0, sdkSessionId: undefined });
  const first = kit([fresh], [sandbox('slot1', { sessionIds: ['f'] })]);
  assert.equal(first.p.answer(fresh), undefined);
  assert.equal(fresh.placeReleased, undefined);
  assert.equal(fresh.machineSandbox, 'slot1');
});

test('w5924: the release pass never releases a light folder; it deletes an empty one whose work is over, keeps a new one and one with unpushed work', async () => {
  const done = worker('d', { machineSandbox: 'agent1', wakeAt: iso(NOW + 9 * 3600_000) });
  const open = worker('o', { machineSandbox: 'agent2', wakeAt: iso(NOW + 9 * 3600_000) });
  const sbs = [sandbox('slot1'), light('agent1', { sessionIds: ['d'] }), light('agent2', { sessionIds: ['o'] }), light('agent3', { createdAt: iso(NOW - LIGHT_GRACE_MS + MIN) }), light('agent4', { madeHere: true })];
  const dropped: string[] = [];
  let refuse = true;
  const k = kit([done, open], sbs, {
    workOver: (s) => (s.id === 'd' ? 'its request is closed (w1 done)' : undefined),
    dropLight: async (_m, id) => {
      if (id === 'agent4' && refuse) throw new Error('delete refused: light folder agent4 holds work its remotes lack (x: 1 commit(s) on no remote branch); nothing was deleted');
      dropped.push(id);
      sbs.splice(sbs.findIndex((s) => s.id === id), 1);
    },
  });
  const did = k.p.tick();
  assert.equal(open.placeReleased, undefined, 'a far check-in releases no light folder: it is its own');
  assert.ok(did.some((l) => /deleting the light agent folder pc\/agent1: its worker d stopped with its work over/.test(l)));
  assert.ok(did.some((l) => /deleting the light agent folder pc\/agent4: no worker is in it/.test(l)));
  assert.ok(!did.some((l) => /agent2|agent3/.test(l)), 'open work and a new folder stay');
  assert.match(done.placeReleased?.why ?? '', /light agent folder was deleted/, 'a reopen places it in a new one');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(dropped, ['agent1']);
  assert.match(k.reports.join('\n'), /the light agent folder pc\/agent4 is kept: delete refused/);
  // Refused once: not tried again on every pass, and said once.
  refuse = false;
  k.p.tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(dropped, ['agent1']);
  assert.ok(!dropped.includes('agent4'));
  assert.equal(k.reports.filter((t) => /agent4/.test(t)).length, 1);
});

test("w11545: beast after the move: the light sweep keeps the folder of a worker this portal does not know, and one it neither made nor has a worker of", async () => {
  const done = worker('d', { machineSandbox: 'agent1', wakeAt: iso(NOW + 9 * 3600_000) });
  const both = worker('b', { machineSandbox: 'agent2', wakeAt: iso(NOW + 9 * 3600_000) });
  // agent11 and agent21 were Final Factory's; agent2 had a worker of each portal.
  const sbs = [light('agent1', { sessionIds: ['d'] }), light('agent2', { sessionIds: ['b', 'moved02'] }), light('agent11', { sessionIds: ['moved11'] }), light('agent21'), light('agent22', { madeHere: true, sessionIds: ['moved22'] })];
  const dropped: string[] = [];
  const k = kit([done, both], sbs, { workOver: () => 'its request is closed (w1 done)', dropLight: async (_m, id) => void dropped.push(id) });
  k.p.tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(dropped, ['agent1'], 'the control: only the folder of its own finished worker');
});

test('w11545: lothdesktop/agent9: the light sweep asks for no folder of a worker whose requests went partly to another portal, however often it runs', async () => {
  // Known here, stopped, its requests here closed; its Final Factory requests are in the other portal.
  const shared = worker('238732e7', { machineSandbox: 'agent9' });
  const own = worker('own', { machineSandbox: 'agent10' });
  const sbs = [light('agent9', { sessionIds: ['238732e7'] }), light('agent10', { sessionIds: ['own'] })];
  const dropped: string[] = [];
  const k = kit([shared, own], sbs, { workOver: () => 'its request is closed (w1 done)', split: (s) => s.id === '238732e7', dropLight: async (_m, id) => void dropped.push(id) });
  for (let i = 0; i < 3; i++) {
    k.p.tick();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(dropped.includes('agent10') && !dropped.includes('agent9'), dropped.join(' '));
  assert.equal(shared.placeReleased, undefined, 'nor is it marked as having left');
});

test('w6769: the light sweep reads the sessions once per pass, not once per folder, with the same verdicts', async () => {
  const run = async (folders: number) => {
    const sessions: SessionInfo[] = [];
    const sbs: MachineSandbox[] = [sandbox('slot1')];
    for (let i = 1; i <= folders; i++) {
      sbs.push(light(`agent${i}`));
      // Odd folders: their worker's work is over. Even ones: open work. Every third: a second worker that still runs there.
      sessions.push(worker(`s${i}`, { machineSandbox: `agent${i}`, wakeAt: iso(NOW + 9 * 3600_000) }));
      if (i % 3 === 0) sessions.push(worker(`r${i}`, { machineSandbox: `agent${i}`, status: 'running' }));
      // The same folder name on another computer, running: never counted for this one's folder.
      sessions.push(worker(`x${i}`, { machineId: 'pc2', machineSandbox: `agent${i}`, status: 'running' }));
    }
    const k = kit(sessions, sbs, { workOver: (s) => (Number(s.id.slice(1)) % 2 ? 'its request is closed' : undefined), dropLight: async () => undefined });
    let reads = 0;
    (k.p as unknown as { d: { sessions: () => Iterable<SessionInfo> } }).d.sessions = () => {
      reads++;
      return sessions;
    };
    const did = k.p.tick().filter((l) => /light agent folder/.test(l));
    await new Promise((r) => setTimeout(r, 10));
    return { did, reads };
  };
  const few = await run(3);
  const many = await run(30);
  // Odd folders with no running second worker are deleted: 1, 5, 7, 11, ... (3, 9, 15, ... hold a running one).
  const want = Array.from({ length: 30 }, (_, k) => k + 1).filter((i) => i % 2 === 1 && i % 3 !== 0);
  assert.deepEqual(many.did.map((l) => Number(/pc\/agent(\d+)/.exec(l)?.[1])), want);
  assert.ok(many.did.every((l) => /its worker s\d+ stopped with its work over/.test(l)));
  assert.deepEqual(few.did.map((l) => /pc\/agent(\d+)/.exec(l)?.[1]), ['1']);
  assert.equal(many.reads, few.reads, `the sessions are read as often for 30 folders as for 3 (${few.reads} and ${many.reads})`);
});

// ---------------------------------------------------------------- the portal and a real daemon (machineSandboxesTestKit)

test('w5924: through a real daemon: its hello offers light folders; the portal makes one, sees it apart from the game sandboxes, and deletes it', async (t) => {
  const r = repos();
  const cfg = { dataDir: path.join(r.root, 'data'), limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' }, defaultBase: 'origin/master' } as unknown as Config;
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const store = new Store(cfg.dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  mm.hooks = { specFor: () => ({ cwd: path.join(r.root, 'app', 'agents', 'x'), settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: r.main, protectedPaths: [], gameRepos: [] } }), handlersFor: () => ({}) };
  mm.cleanupFor = () => ({ everyMinutes: 0, softFreeGB: 0, staleOutput: { nightlyRoots: [] } });
  mm.lightLimit = () => 7;
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { token } = mm.register({ id: 'pc', host: 'pc', purpose: 'unused', status: 'ready', repoPath: r.main, home: r.root, portalUrl: url, sandboxRoot: r.sbRoot, maxSandboxes: 1, maxAgentsPerSandbox: 1, maxUnity: 1 });
  const { d: poolDeps } = deps(r.main);
  const daemon = new Daemon({ portalUrl: url, id: 'pc', token, repoPath: r.main, appDir: path.join(r.root, 'app'), claude: 'no-such-claude', pinnedClaude: 'off', maxSessions: 1, maxEventsFile: null, sandboxCacheTrim: false }, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES, poolDeps);
  t.after(async () => {
    daemon.shutdown();
    server.close();
    await until('the daemon gone', () => !mm.isOnline('pc'), 5000).catch(() => undefined);
    store.flush();
    await store.saved();
    r.cleanup();
  });
  daemon.start();
  await until('online with hello', () => mm.isOnline('pc') && !!store.machines.get('pc')?.info);
  assert.equal(mm.offersLight('pc'), true);
  // w10895: the daemon knows the limit its clean-up of deleted folders goes by, and says what of them is still there.
  const inner = daemon as unknown as { lightLimit?: number; leavingsKept: { path: string; why: string }[]; reportSandboxes: () => void };
  assert.equal(inner.lightLimit, 7);
  inner.leavingsKept = [{ path: '/x/agent9', why: 'locked' }];
  inner.reportSandboxes();
  await until('what is left told', () => mm.leavingsOf('pc')[0]?.why === 'locked');
  inner.leavingsKept = [];
  inner.reportSandboxes();
  await until('and gone again', () => !mm.leavingsOf('pc').length);
  // Its one game sandbox made: the pool is full for game work.
  await mm.createSandbox('pc', { name: 'sb1' });
  await until('sb1 ready', () => store.machines.get('pc')?.sandboxes?.find((s) => s.id === 'sb1')?.status === 'ready');
  await assert.rejects(mm.createSandbox('pc', { name: 'sb2' }), /max_sandboxes|limit|1 of 1|full/i, 'no second game sandbox');
  // A light folder is made all the same, inside the sandbox root, and listed apart.
  const a = await mm.createLightFolder('pc', 'w9001');
  assert.equal(a.id, 'agent1');
  assert.equal(a.kind, 'light');
  assert.equal(path.resolve(a.path), path.resolve(path.join(r.sbRoot, LIGHT_DIR, 'agent1')));
  assert.ok(fs.statSync(a.path).isDirectory());
  const b = await mm.createLightFolder('pc', 'w9002');
  assert.equal(b.id, 'agent2');
  const m = store.machines.get('pc')!;
  assert.deepEqual(gameSandboxes(m.sandboxes).map((s) => s.id), ['sb1']);
  assert.deepEqual(lightFolders(m.sandboxes).map((s) => s.id), ['agent1', 'agent2']);
  // The worker installer's --max-sandboxes check reads whoami (w5924: it counted the light folders and refused updates).
  const me = mm.selfStatus('pc');
  assert.deepEqual(me.sandboxes, ['sb1'], 'whoami lists game sandboxes only');
  assert.deepEqual(me.lights, ['agent1', 'agent2']);
  await assert.rejects(mm.unity('pc', 'start', false, 'agent1'), /light agent folder \(w5924\).*no Unity editor/);
  await assert.rejects(mm.deleteLightFolder('pc', 'sb1'), /is a game sandbox, not a light folder/);
  // A clone with an unpushed commit keeps it; once gone, the folder is deleted.
  const clone = path.join(b.path, 'repo');
  execFileSync('git', ['init', '-q', clone]);
  execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'wip']);
  await assert.rejects(mm.deleteLightFolder('pc', 'agent2'), /delete refused: light folder agent2 holds work its remotes lack \(repo: 1 commit\(s\) its remotes do not have now\)/);
  assert.ok(fs.existsSync(clone));
  // w10896: a finished worker's folder gives its state's mark, over the wire, and goes only for the mark it still has.
  fs.writeFileSync(path.join(a.path, 'notes.md'), 'findings');
  const refused = (over: true | 'warn', cleared?: string) => mm.deleteLightFolder('pc', 'agent1', false, false, { over, cleared }).then(() => assert.fail('deleted'), (e: Error) => splitFolderState(e.message));
  const { mark, items } = (await refused(true)).state!;
  assert.ok(items.some((i) => /notes\.md/.test(i)));
  fs.writeFileSync(path.join(a.path, 'late.md'), 'more');
  const later = (await refused(true, mark)).state!.mark;
  assert.notEqual(later, mark);
  await mm.deleteLightFolder('pc', 'agent1', false, false, { over: true, cleared: later });
  assert.ok(!fs.existsSync(a.path));
  await until('agent1 gone from the store', () => !store.machines.get('pc')!.sandboxes!.some((s) => s.id === 'agent1'));
  assert.deepEqual(gameSandboxes(store.machines.get('pc')!.sandboxes).map((s) => s.id), ['sb1'], 'the game sandbox untouched');
  // w10895: the next one takes the lowest unused number, and a worker still recorded under it does not come with it.
  const old = worker('old', { machineSandbox: 'agent1' });
  store.sessions.set('old', old);
  const again = await mm.createLightFolder('pc', 'w9003');
  assert.equal(again.id, 'agent1');
  assert.equal(old.placeReleased?.retired, 'gone');
  assert.ok(Date.parse(again.createdAt) > Date.parse(old.placeReleased!.at), 'it left before the new folder was made');
  store.sessions.delete('old');
  // One made at the same time gets the number after the taken ones, not one more another computer is using.
  const [c, d] = await Promise.all([mm.createLightFolder('pc', 'w9004'), mm.createLightFolder('pc', 'w9005')]);
  assert.deepEqual([c.id, d.id].sort(), ['agent3', 'agent4']);
  // A folder on disk that was not listed is its worker's still: another number is taken, and the worker keeps it.
  fs.mkdirSync(path.join(r.sbRoot, LIGHT_DIR, 'agent5'));
  const kept = worker('kept', { machineSandbox: 'agent5' });
  store.sessions.set('kept', kept);
  assert.equal((await mm.createLightFolder('pc', 'w9006')).id, 'agent6');
  assert.equal(kept.placeReleased, undefined);
  store.sessions.delete('kept');
  // w11250: a call whose computer went away while it ran says so when it times out; one that was only slow does not.
  const calls = mm as unknown as { post: () => void; sandboxCall: (id: string, msg: object, ms: number) => Promise<string>; detach: (id: string) => void };
  calls.post = () => undefined;
  await assert.rejects(calls.sandboxCall('pc', { op: 'delete' }, 20), (e: Error & { cut?: true }) => /did not answer in 0 minutes$/.test(e.message) && !e.cut);
  const lost = assert.rejects(calls.sandboxCall('pc', { op: 'delete' }, 200), (e: Error & { cut?: true }) => /its daemon restarted or its link dropped meanwhile$/.test(e.message) && e.cut === true);
  calls.detach('pc');
  await lost;
});

/** Retires at `cap` on "pc" of the given folders, each `agentN` with one worker `wN`; answers the ids asked for, pass by pass. */
function numbered(list: [n: number, over?: Partial<SessionInfo>][], cap: number, o: { refuse?: Record<string, string> } = {}) {
  let now = NOW;
  const sessions = list.map(([n, over]) => waiting(`w${n}`, `agent${n}`, 300, over));
  const sbs = list.map(([n]) => light(`agent${n}`, { sessionIds: [`w${n}`] }));
  const asked: string[] = [];
  const k = kit(sessions, sbs, {
    now: () => now,
    dropLight: async (_m, id) => assert.fail(id),
    lightCap: () => ({ mode: 'on', cap }),
    retireLight: async (_m, id) => {
      asked.push(id);
      if (o.refuse?.[id]) throw new Error(o.refuse[id]);
      sbs.splice(sbs.findIndex((s) => s.id === id), 1);
      return `Deleted light folder ${id} (/x).`;
    },
  });
  const pass = async (min = 1) => {
    now += min * MIN;
    k.p.tick();
    await settle();
  };
  return { k, sessions, sbs, asked, pass };
}

test('w10895: a waiting worker\'s folder numbered above the limit goes though the count is within it; one at or below it stays, gap or not', async () => {
  const r = numbered([[2], [5], [9]], 6);
  await r.pass();
  await r.pass();
  assert.deepEqual(r.asked, ['agent9']);
  assert.match(r.sessions[2]!.placeReleased!.why, /its number is above pc's limit of 6/);
});

/** `numbered`, with workers of status "idle" live until stopped, and messages queued `queuedMin` ago. */
function early(list: Parameters<typeof numbered>[0], cap: number, mode: LightCapMode | undefined, o: { keep?: string[]; queuedMin?: number; refuse?: Record<string, string>; stubborn?: string[] } = {}) {
  let now = NOW;
  const sessions = list.map(([n, over]) => waiting(`w${n}`, `agent${n}`, 300, over));
  const sbs = list.map(([n]) => light(`agent${n}`, { sessionIds: [`w${n}`] }));
  const live = new Set(sessions.filter((s) => s.status !== 'stopped').map((s) => s.id));
  const asked: string[] = [];
  const stopped: string[] = [];
  const k = kit(sessions, sbs, {
    now: () => now,
    isLive: (id) => live.has(id),
    keepLive: (id) => (o.keep?.includes(id) ? 'its own background job is still at work' : undefined),
    queuedSince: () => NOW - (o.queuedMin ?? 60) * MIN,
    stopLive: (id, _why, folder) => {
      assert.equal(folder, true);
      stopped.push(id);
      if (o.stubborn?.includes(id)) return;
      live.delete(id);
      const s = sessions.find((x) => x.id === id)!;
      s.status = 'stopped';
      s.lastActivityAt = iso(now);
    },
    dropLight: async (_m, id) => assert.fail(id),
    lightCap: () => ({ mode: 'on', cap, early: mode }),
    retireLight: async (_m, id) => {
      asked.push(id);
      if (o.refuse?.[id]) throw new Error(o.refuse[id]);
      sbs.splice(sbs.findIndex((s) => s.id === id), 1);
      return `Deleted light folder ${id} (/x).`;
    },
  });
  const pass = async (min = 1) => {
    now += min * MIN;
    k.p.tick();
    await settle();
  };
  /** It worked just now and waits with an idle process again. */
  const again = (id: string) => {
    const s = sessions.find((x) => x.id === id)!;
    live.add(id);
    s.status = 'idle';
    s.lastActivityAt = iso(now + MIN);
    delete s.releaseDue;
  };
  return { k, sessions, sbs, asked, stopped, pass, again };
}
const idle: Partial<SessionInfo> = { status: 'idle' };
const queuedMsg: Partial<SessionInfo> = { queuedSend: '5 agents mid-turn on pc' };

test('w10897: early "on": an idle worker over the limit is stopped, highest number first, and the next pass retires its folder', async () => {
  const r = early([[1, idle], [2, idle], [3, idle], [4, idle], [5, idle]], 2, 'on');
  await r.pass();
  assert.deepEqual(r.stopped, ['w5', 'w4'], 'two at once');
  assert.deepEqual(r.asked, []);
  await r.pass();
  assert.deepEqual(r.asked, ['agent5', 'agent4']);
  for (let i = 0; i < 4; i++) await r.pass();
  assert.deepEqual(r.stopped, ['w5', 'w4', 'w3'], 'only as many as are over');
  assert.deepEqual(r.asked, ['agent5', 'agent4', 'agent3']);
});

test('w10897: early "on": stopped workers\' folders go before any idle worker is stopped', async () => {
  const r = early([[1], [2, idle], [3, idle]], 2, 'on');
  for (let i = 0; i < 3; i++) await r.pass();
  assert.deepEqual([r.asked, r.stopped[0]], [['agent1', 'agent3'], 'w3'], 'agent1 first; then agent3, numbered above the limit');
});

test('w10897: early "warn", "off" and unset stop and retire nothing more; "warn" journals it once', async () => {
  for (const mode of ['warn', 'off', undefined] as const) {
    const logged: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void logged.push(a.join(' '));
    try {
      const r = early([[1, idle], [2, queuedMsg], [3, idle]], 1, mode);
      await r.pass();
      await r.pass();
      assert.deepEqual([r.stopped, r.asked], [[], []]);
      assert.ok(r.sessions.every((s) => !s.placeReleased && !s.releaseDue));
    } finally {
      console.log = log;
    }
    assert.equal(logged.filter((l) => /would stop the idle worker of, or retire under a waiting message, agent3, agent2 /.test(l)).length, mode === 'warn' ? 1 : 0);
  }
});

test('w10897: early "on" leaves a worker that runs, asks, is due soon, has a job, worked lately, was refused or lost a folder lately', async () => {
  const r = early(
    [
      [11, { status: 'running' }],
      [12, { ...idle, pendingPermissions: [{}] as unknown as SessionInfo['pendingPermissions'] }],
      [13, { ...idle, wakeAt: iso(NOW + 10 * MIN) }],
      [14, { ...idle, backgroundJobs: [{ type: 'shell', description: 'x' }] }],
      [15, { ...idle, lastActivityAt: iso(NOW - 5 * MIN) }],
      [16, { ...idle, lightRetiredAt: iso(NOW - 60 * MIN) }],
      [17, idle],
      [18, { ...idle, ...queuedMsg }],
      [19, { ...queuedMsg, queuedOn: 'machine' }],
    ],
    1,
    'on',
    { keep: ['w17'] },
  );
  await r.pass();
  await r.pass();
  assert.deepEqual([r.stopped, r.asked], [[], []]);
  // A far check-in does not hold it: it resumes a stopped worker.
  const far = early([[1], [9, { ...idle, wakeAt: iso(NOW + 300 * MIN) }]], 2, 'on');
  await far.pass();
  assert.deepEqual(far.stopped, ['w9']);
  // What the daemon refused is not asked, nor its worker stopped, again and again.
  const no = early([[9, idle]], 4, 'on', { refuse: { agent9: 'delete refused: light folder agent9 holds what a new clone would lack; nothing was deleted' } });
  for (let i = 0; i < 5; i++) await no.pass();
  assert.deepEqual([no.stopped, no.asked], [['w9'], ['agent9']]);
  assert.equal(no.sessions[0]!.placeReleased, undefined);
});

test('w10897: a message that waited 30 min for an agent place no longer keeps the folder; no new one is made until a place is free', async () => {
  const fresh = early([[9, queuedMsg]], 4, 'on', { queuedMin: 5 });
  await fresh.pass();
  assert.deepEqual(fresh.asked, []);
  const r = early([[9, queuedMsg]], 4, 'on');
  await r.pass();
  assert.deepEqual(r.asked, ['agent9']);
  assert.equal(r.sessions[0]!.placeReleased?.retired, 'gone');
  let full: string | undefined = '5 agents mid-turn on pc (its agent cap 5)';
  const w = r.sessions[0]!;
  const k = kit([w], r.sbs, { agentsFull: () => full });
  const held = k.p.answer(w) ?? '';
  assert.match(held, /^waiting for an agent place before its light agent folder is made: 5 agents mid-turn on pc/);
  assert.doesNotMatch(held, ROOM_WAIT, 'no reason to move it to another computer');
  await settle();
  assert.deepEqual(k.made, []);
  full = undefined;
  assert.match(k.p.answer(w) ?? '', /new light agent folder/);
  await settle();
  assert.equal(k.made.length, 1);
  assert.equal(w.placeReleased, undefined);
});

test('w10897: folders being made count against the free agent places', async () => {
  const gone = (n: number) => waiting(`w${n}`, `agent${n}`, 300, { ...queuedMsg, placeReleased: { at: iso(NOW - 60 * MIN), sandbox: `agent${n}`, branch: '', why: 'x', retired: 'gone' } });
  const [a, b] = [gone(1), gone(2)];
  const k = kit([a, b], [], { agentsFull: (_m, coming) => (4 + coming >= 5 ? `4 agents mid-turn on pc, ${coming} about to start` : undefined) });
  assert.match(k.p.answer(a) ?? '', /being placed in a new light agent folder/);
  assert.match(k.p.answer(b) ?? '', /^waiting for an agent place/);
  await settle();
  assert.equal(k.made.length, 1);
});

test('w10897: early "on": unsaved work refused once keeps its idle worker running for 4 hours, though it worked in between', async () => {
  const r = early([[9, idle]], 4, 'on', { refuse: { agent9: 'delete refused: light folder agent9 holds work its remotes lack (ffu: 1 commit(s) on no remote branch); nothing was deleted' } });
  await r.pass();
  await r.pass();
  assert.deepEqual([r.stopped, r.asked], [['w9'], ['agent9']]);
  r.again('w9');
  await r.pass(40);
  await r.pass(60);
  assert.deepEqual(r.stopped, ['w9']);
  await r.pass(200);
  assert.deepEqual(r.stopped, ['w9', 'w9']);
});

test('w10897: early "on": a process that outlives its stop gives its turn to the next folder', async () => {
  const r = early([[7, idle], [8, idle], [9, idle]], 4, 'on', { stubborn: ['w9', 'w8'] });
  await r.pass();
  assert.deepEqual(r.stopped, ['w9', 'w8']);
  await r.pass(15);
  assert.deepEqual(r.stopped, ['w9', 'w8', 'w7']);
});

test('w10895: over the limit the highest numbers go first, down to the limit', async () => {
  const r = numbered([[1], [2], [3], [11], [12], [13]], 3);
  for (let i = 0; i < 4; i++) await r.pass();
  assert.deepEqual(r.asked, ['agent13', 'agent12', 'agent11']);
});

test('w10895: a folder above the limit that is in use stays with its number, and why is told', async () => {
  const r = numbered([[8, { status: 'running' }], [9, { queuedSend: {} as SessionInfo['queuedSend'] }], [10, { lastActivityAt: iso(NOW - 5 * MIN) }]], 4);
  await r.pass();
  assert.deepEqual(r.asked, []);
  assert.deepEqual(r.sbs.map((sb) => r.k.p.lightKept('pc', sb)?.why), ['w8: its process runs', 'w9: a message to it is queued', 'w10: it worked in the last 30 min']);
});

test('w10337: an idle process that keeps its folder says how long it is idle and what keeps the early release from it', async () => {
  const at = (min: number, over: Partial<SessionInfo> = {}) => ({ ...idle, lastActivityAt: iso(NOW - min * MIN), ...over });
  const r = early([[6, at(11)], [7, at(49, { wakeAt: iso(NOW + 20 * MIN) })], [8, at(49, { lightRetiredAt: iso(NOW - 60 * MIN) })], [9, at(49, { queuedSend: {} as SessionInfo['queuedSend'] })]], 1, 'on');
  await r.pass(); // one minute on
  assert.deepEqual(r.stopped, []);
  assert.deepEqual(r.sbs.map((sb) => r.k.p.lightKept('pc', sb)?.why), [
    'w6: its process runs, idle for 12 min: it worked in the last 30 min',
    'w7: its process runs, idle for 50 min: its check-in is due soon',
    'w8: its process runs, idle for 50 min: it lost a folder in the last hours',
    'w9: its process runs, idle for 50 min',
  ]);
});

test('w10895: a worker that lost its folder in the last hours keeps the next one within the limit, and goes last over it', async () => {
  const lately = { lightRetiredAt: iso(NOW - 60 * MIN) };
  const within = numbered([[9, lately]], 4);
  await within.pass();
  assert.deepEqual(within.asked, []);
  await within.pass(4 * 60);
  assert.deepEqual(within.asked, ['agent9'], 'four hours later its number counts again');
  const over = numbered([[1], [2], [9, lately]], 2);
  await over.pass();
  assert.deepEqual(over.asked, ['agent2']);
  // Set when a retired worker gets its next folder.
  const back = numbered([[9]], 4);
  await back.pass();
  const at = back.sessions[0]!.placeReleased!.at;
  back.k.p.answer(back.sessions[0]!);
  await settle();
  assert.equal(back.sessions[0]!.placeReleased, undefined);
  assert.equal(back.sessions[0]!.lightRetiredAt, at);
});

test('w10895: a folder refused for unsaved work says so and is asked again once its worker worked, its work is reported saved, or it is another folder', async () => {
  const no = 'delete refused: light folder agent9 holds work its remotes lack (ffu: 2 commit(s) on no remote branch); nothing was deleted';
  const mk = async () => {
    const r = numbered([[9]], 4, { refuse: { agent9: no } });
    await r.pass();
    await r.pass(60);
    assert.deepEqual(r.asked, ['agent9'], 'not asked every pass');
    return r;
  };
  const r = await mk();
  const kept = r.k.p.lightKept('pc', r.sbs[0]!)!;
  assert.equal(kept.unsaved, true);
  assert.match(kept.why, /ffu: 2 commit\(s\) on no remote branch/);
  assert.equal(r.k.p.lightKept('pc', { ...r.sbs[0]!, createdAt: iso(NOW) }), undefined, 'not the next folder of that number');
  r.k.p.retryLight('pc', 'agent9');
  await r.pass();
  assert.equal(r.asked.length, 2);
  const worked = await mk();
  worked.sessions[0]!.lastActivityAt = iso(NOW + 62 * MIN);
  await worked.pass(10);
  assert.equal(worked.asked.length, 1, 'it worked just now');
  await worked.pass(30);
  assert.equal(worked.asked.length, 2);
  const other = await mk();
  other.sbs[0]!.createdAt = iso(NOW + 5 * MIN);
  await other.pass(60);
  assert.equal(other.asked.length, 2);
});

test('w10895: stopping an idle worker does not start its 30 minutes again', async () => {
  const r = numbered([[9, { lastActivityAt: iso(NOW), releaseDue: { at: iso(NOW), why: 'stopped while idle: idle for 61 min', workedAt: iso(NOW - 61 * MIN) } }]], 4);
  await r.pass();
  assert.deepEqual(r.asked, ['agent9']);
  // The stop never reached its process, which worked on: that is its last work.
  const on = numbered([[9, { lastActivityAt: iso(NOW - 5 * MIN), releaseDue: { at: iso(NOW - 40 * MIN), why: 'stopped while idle: idle for 61 min', workedAt: iso(NOW - 101 * MIN) } }]], 4);
  await on.pass();
  assert.deepEqual(on.asked, []);
});

test('w6993: lightSweepLeft: a worker that left an earlier folder of the same id holds it only under "off" and "warn" (which journals it once); "on" and unset (w7077) delete it', async () => {
  const left = { at: iso(NOW - 120 * MIN), sandbox: 'agent2', branch: '', why: 'its work is over and its light agent folder was deleted (w5924)' };
  const mk = () => {
    // Its request reopened after it left (no message yet); the folder's own worker finished.
    const gone = worker('gone', { machineSandbox: 'agent2', placeReleased: left });
    const cur = worker('cur', { machineSandbox: 'agent2' });
    // A left worker due a check-in still holds its folder under "on".
    const waking = worker('waking', { machineSandbox: 'agent3', placeReleased: left, wakeAt: iso(NOW + 10 * MIN) });
    return [gone, cur, waking];
  };
  const run = async (mode: unknown) => {
    const sessions = mk();
    const sbs = [light('agent2', { sessionIds: ['gone', 'cur'] }), light('agent3', { sessionIds: ['waking'] })];
    const dropped: string[] = [];
    const logged: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void logged.push(a.join(' '));
    try {
      const k = kit(sessions, sbs, { workOver: (s) => (s.id === 'cur' ? 'its request is closed (w2 done)' : undefined), lightSweepLeft: () => mode, dropLight: async (_m, id) => void dropped.push(id) });
      const did = [...k.p.tick(), ...k.p.tick()];
      await new Promise((r) => setTimeout(r, 10));
      return { did, dropped, logged: logged.filter((l) => /would delete the light agent folder/.test(l)), cur: sessions[1] };
    } finally {
      console.log = log;
    }
  };
  for (const mode of ['warn', 'bogus']) {
    const r = await run(mode);
    assert.deepEqual(r.dropped, [], `${String(mode)}: today's rule keeps it`);
    assert.deepEqual(r.logged, ['place again: would delete the light agent folder pc/agent2 (lightSweepLeft "warn", w6993): only workers that left it hold it: gone'], `${String(mode)}: said once, agent3 not`);
    assert.equal(r.cur.placeReleased, undefined);
  }
  const off = await run('off');
  assert.deepEqual([off.dropped, off.logged], [[], []], 'off: today\'s rule, nothing journalled');
  for (const mode of ['on', undefined, null]) {
    const r = await run(mode);
    assert.deepEqual(r.dropped, ['agent2'], `${String(mode)}: deleted; the one due a check-in keeps agent3`);
    assert.deepEqual(r.logged, [], `${String(mode)}: no warn line`);
  }
  const on = await run('on');
  assert.ok(on.did.some((l) => /deleting the light agent folder pc\/agent2: .*or left it earlier with work open elsewhere \(gone; lightSweepLeft "on", w6993\)/.test(l)));
  assert.match(on.cur.placeReleased?.why ?? '', /light agent folder was deleted/);
});

test('w11705: "not yet" from the daemon: its worker keeps its place, nobody is told, and it is asked again ten minutes later until it goes', async () => {
  let now = NOW;
  const w = worker('d', { machineSandbox: 'agent1' });
  const old = worker('o', { machineSandbox: 'agent1', placeReleased: { at: iso(NOW - 120 * MIN), sandbox: 'agent1', branch: '', why: 'x' } });
  const before = worker('b', { machineSandbox: 'agent1', placeReleased: { at: iso(NOW - 9000 * MIN), sandbox: 'agent1', branch: '', why: 'x' } });
  const sbs = [light('agent1', { sessionIds: ['d', 'o', 'b'], createdAt: iso(NOW - 300 * MIN) })];
  const asked: { workers: string[]; left: string[] }[] = [];
  let refusal: string | undefined = `delete refused: light folder agent1: its worker counts as closed for less than 30 min; nothing was deleted; ${SWEEP_WAITS}`;
  const retired: string[] = [];
  const k = kit([w, old, before], sbs, {
    now: () => now,
    workOver: () => 'its request is closed (w1 done)',
    // Over its limit too: the limit takes no finished worker's folder past the sweep's wait.
    lightCap: () => ({ mode: 'on', cap: 0 }),
    retireLight: async (_m, id) => (retired.push(id), 'Deleted'),
    dropLight: async (_m, _id, sweep) => {
      asked.push(sweep);
      if (refusal) throw new Error(refusal);
      sbs.length = 0;
      return 'deleted';
    },
  });
  const did: string[] = [];
  const pass = async (min: number) => {
    now += min * MIN;
    did.push(...k.p.tick().filter((l) => /deleting the light/.test(l)));
    await new Promise((r) => setTimeout(r, 10));
  };
  await pass(0);
  assert.deepEqual(asked[0]?.workers, ['d', 'o'], 'one released before this folder was made was never in it');
  assert.deepEqual(asked[0]?.left, ['o']);
  assert.equal(w.placeReleased, undefined, 'a message that reopens its work finds it in its folder');
  assert.ok(old.placeReleased);
  await pass(5);
  assert.equal(asked.length, 1);
  await pass(6);
  assert.equal(asked.length, 2);
  assert.deepEqual([k.reports, did.length, retired], [[], 1, []], 'said once');
  // Its wait is over, but it holds something: that is told.
  refusal = 'delete refused: light folder agent1 holds what a new clone would lack (x)';
  await pass(11);
  assert.equal(k.reports.length, 1);
  assert.ok(w.placeReleased);
  await pass(30);
  assert.equal(asked.length, 3, 'and it is asked about again only after hours');
  refusal = undefined;
  await pass(400);
  assert.equal(sbs.length, 0);
});

test('w11705: a wait that lasts for hours (a stalled request) is told once, and the folder limit may then take the folder; a clean-up that only lists is never told', async () => {
  for (const [why, told] of [['its worker d is not done with it: it is on a request that is not closed', true], ['the clean-up only lists (machines.cleanup.staleOutput)', false]] as const) {
    let now = NOW;
    const retired: string[] = [];
    const k = kit([worker('d', { machineSandbox: 'agent1' })], [light('agent1', { sessionIds: ['d'], createdAt: iso(NOW - 300 * MIN) })], {
      now: () => now,
      workOver: () => 'its request is stalled',
      lightCap: () => ({ mode: 'on', cap: 0 }),
      retireLight: async (_m, id) => (retired.push(id), 'Deleted'),
      dropLight: async () => Promise.reject(new Error(`delete refused: light folder agent1: ${why}; nothing was deleted; ${SWEEP_WAITS}`)),
    });
    const pass = async (min: number) => {
      for (let i = 0; i < min; i += 11) {
        now += 11 * MIN;
        k.p.tick();
        await new Promise((r) => setTimeout(r, 2));
      }
    };
    await pass(340);
    assert.deepEqual([k.reports, retired], [[], []]);
    await pass(60);
    assert.equal(k.reports.length, told ? 1 : 0);
    now += MIN;
    k.p.tick();
    assert.deepEqual(retired.slice(0, 1), told ? ['agent1'] : []);
    await pass(120);
    assert.equal(k.reports.filter((r) => /could not be deleted for/.test(r)).length, told ? 1 : 0);
  }
});

test('w11705: a worker that came back to its folder for hours begins a new wait: nothing is told and the limit does not take it', async () => {
  let now = NOW;
  const w = worker('d', { machineSandbox: 'agent1' });
  const retired: string[] = [];
  let asked = 0;
  const k = kit([w], [light('agent1', { sessionIds: ['d'], createdAt: iso(NOW - 300 * MIN) })], {
    now: () => now,
    workOver: () => 'its request is closed',
    lightCap: () => ({ mode: 'on', cap: 0 }),
    retireLight: async (_m, id) => (retired.push(id), 'Deleted'),
    dropLight: async () => (asked++, Promise.reject(new Error(`delete refused: light folder agent1: its worker closed less than 30 min ago; nothing was deleted; ${SWEEP_WAITS}`))),
  });
  const tick = async () => {
    k.p.tick();
    await new Promise((r) => setTimeout(r, 5));
  };
  await tick();
  now += 7 * 60 * MIN;
  w.lastActivityAt = iso(now - MIN);
  await tick();
  assert.equal(asked, 2);
  now += MIN;
  await tick();
  assert.deepEqual([k.reports, retired], [[], []]);
});

test('w11250: no folder is asked about while its daemon is updated, and one cut off by a restart is asked again in an hour, not six', async () => {
  let now = NOW;
  let updating = true;
  let asked = 0;
  let err: Error = Object.assign(new Error('machine pc did not answer in 10 minutes: its daemon restarted or its link dropped meanwhile'), { cut: true });
  const k = kit([], [light('agent1', { madeHere: true })], { now: () => now, daemonUpdating: (id) => id === 'pc' && updating, dropLight: async () => (asked++, assert.fail(err)) });
  const pass = async () => {
    k.p.tick();
    await new Promise((r) => setTimeout(r, 10));
    return asked;
  };
  assert.equal(await pass(), 0, 'its daemon is about to restart');
  updating = false;
  assert.equal(await pass(), 1, 'updated: asked at the next pass');
  now += LIGHT_SOON_MS - MIN;
  assert.equal(await pass(), 1);
  now += 2 * MIN;
  err = new Error('machine pc did not answer in 10 minutes');
  assert.equal(await pass(), 2, 'cut off: again after an hour');
  now += LIGHT_SOON_MS + MIN;
  assert.equal(await pass(), 2, 'a plain time-out waits the six hours as before');
});

test('w6993: a released worker resumes in its own light folder only while that folder is the one it left: not one being deleted, not a reused id made after it left', async () => {
  // Being deleted: the sweep marks its worker released and starts the delete; a message before the delete ends places it
  // in a new folder, not in the one going away.
  const d = worker('d', { machineSandbox: 'agent1' });
  let finish!: () => void;
  const sbs = [light('agent1', { sessionIds: ['d'] })];
  const k = kit([d], sbs, {
    workOver: () => 'its request is closed (w1 done)',
    dropLight: () => new Promise<void>((res) => (finish = res)),
  });
  assert.ok(k.p.tick().some((l) => /deleting the light agent folder pc\/agent1/.test(l)));
  assert.match(d.placeReleased?.why ?? '', /light agent folder was deleted/);
  assert.match(k.p.answer(d) ?? '', /being placed in a new light agent folder on pc/, 'not back in agent1 while it is deleted');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(d.machineSandbox, 'agent2');
  assert.equal(d.placeReleased, undefined);
  finish();
  await new Promise((r) => setTimeout(r, 10));
  // A reused id: it left agent3 two hours ago; the agent3 there now was made an hour ago for another worker.
  const r = worker('r', { machineSandbox: 'agent3', placeReleased: { at: iso(NOW - 120 * MIN), sandbox: 'agent3', branch: '', why: 'its work is over and its light agent folder was deleted (w5924)' } });
  const other = worker('o', { machineSandbox: 'agent3', status: 'running' });
  const sbs2 = [light('agent1'), light('agent2'), light('agent3', { createdAt: iso(NOW - 60 * MIN), sessionIds: ['r', 'o'] })];
  const k2 = kit([r, other], sbs2);
  assert.match(k2.p.answer(r) ?? '', /being placed in a new light agent folder on pc/, 'not into another worker\'s folder');
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(r.machineSandbox, 'agent4');
  assert.deepEqual(sbs2.find((s) => s.id === 'agent3')!.sessionIds, ['o'], 'its record left the reused folder');
  // Its own folder, made before it left (a delete refused over unpushed work): it resumes there, as before.
  const back = worker('b', { machineSandbox: 'agent1', placeReleased: { at: iso(NOW - 10 * MIN), sandbox: 'agent1', branch: '', why: 'its work is over and its light agent folder was deleted (w5924)' } });
  const k3 = kit([back], [light('agent1', { sessionIds: ['b'] })]);
  assert.equal(k3.p.answer(back), undefined);
  assert.equal(back.machineSandbox, 'agent1');
  assert.equal(k3.made.length, 0);
});

test('w7787: a worker the light sweep released (no branch) whose work is over resumes in a light folder, never a switch of a game slot to branch \'\'', async () => {
  const w = worker('w1', { machineSandbox: 'agent1', placeReleased: { at: iso(NOW - MIN), sandbox: 'agent1', branch: '', why: 'its work is over and its light agent folder was deleted (w5924)' } });
  const switched: string[] = [];
  const k = kit([w], [sandbox('slot1'), sandbox('slot2')], { agentOnly: false, switched });
  assert.match(k.p.answer(w) ?? '', /being placed in a new light agent folder on pc/);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(switched, [], 'no game slot was asked to switch');
  assert.equal(k.made.length, 1, 'one light folder made');
  assert.equal(w.machineSandbox, k.made[0].split(':')[0]);
  assert.equal(w.placeReleased, undefined);
  // Where the daemon makes no light folders: an agent seat, still no switch.
  const v = worker('v1', { machineSandbox: 'agent1', placeReleased: { at: iso(NOW - MIN), sandbox: 'agent1', branch: '', why: 'swept' } });
  const k2 = kit([v], [sandbox('slot1', { sessionIds: [] })], { agentOnly: false, light: false, switched });
  assert.equal(k2.p.answer(v), undefined);
  assert.deepEqual(switched, []);
  assert.equal(v.machineSandbox, 'slot1');
  assert.equal(v.placeReleased, undefined);
});

// ---------------------------------------------------------------- the limit per computer (w10659)

test('w10659: the limit is the computer\'s agent cap, on everywhere; a computer can have its own limit or mode, and an unknown value deletes nothing', () => {
  assert.deepEqual(lightCapOf(undefined, 'lothdesktop', 20), { mode: 'on', cap: 20, early: 'on', loose: 'on', placed: 'warn' });
  assert.deepEqual(lightCapOf({ machines: { LothDesktop: 12 } }, 'lothdesktop', 20), { mode: 'on', cap: 12, early: 'on', loose: 'on', placed: 'warn' });
  assert.deepEqual(lightCapOf({ machines: { lothdesktop: 'off' } }, 'lothdesktop', 20), { mode: 'off', cap: 20, early: 'on', loose: 'on', placed: 'warn' });
  assert.deepEqual(lightCapOf({ default: 'warn', machines: { m5: 'on' } }, 'beast', 8), { mode: 'warn', cap: 8, early: 'on', loose: 'on', placed: 'warn' });
  assert.deepEqual(lightCapOf(undefined, 'pc', 1), { mode: 'on', cap: 4, early: 'on', loose: 'on', placed: 'warn' }, 'a derived limit has a floor');
  assert.deepEqual(lightCapOf({ machines: { pc: 2 } }, 'pc', 1), { mode: 'on', cap: 2, early: 'on', loose: 'on', placed: 'warn' }, 'an explicit one does not');
  for (const bad of ['on', { default: 'yes' }, { machines: { beast: 0 } }]) assert.equal(lightCapOf(bad, 'beast', 8).mode, 'warn');
  assert.deepEqual(lightCapOf({ early: 'on', machines: { pc: 9 } }, 'pc', 20), { mode: 'on', cap: 9, early: 'on', loose: 'on', placed: 'warn' });
  assert.equal(lightCapOf({ early: 'yes' }, 'pc', 20).early, 'warn');
  assert.deepEqual([lightCapOf({ early: 'warn' }, 'lothdesktop', 20).early, lightCapOf({ early: { m3: 'on' } }, 'LothDesktop', 20).early, lightCapOf({ loose: 'off' }, 'm3', 7).early], ['warn', 'on', 'on'], 'on by default; a setting wins');
  assert.equal(lightCapConfigError({ early: 'off' }), undefined);
  const first = { early: { default: 'warn', PC: 'on' }, loose: { pc: 'off' } };
  assert.equal(lightCapConfigError(first), undefined);
  assert.deepEqual([lightCapOf(first, 'pc', 20), lightCapOf(first, 'beast', 20), lightCapOf(first, 'm3', 20)].map((l) => [l.early, l.loose]), [['on', 'off'], ['warn', 'on'], ['warn', 'on']], 'one computer goes first');
  assert.match(lightCapConfigError({ loose: { pc: 1 } }) ?? '', /loose must be/);
  assert.match(lightCapConfigError({ early: true }) ?? '', /early must be/);
  // w11526: nothing is deleted for where a folder's repositories are until somebody says so, and a value the portal does not know deletes nothing.
  for (const placed of ['off', 'warn', 'on', { default: 'warn', m3: 'on' }]) assert.equal(lightCapConfigError({ placed }), undefined);
  assert.match(lightCapConfigError({ placed: { m3: true } }) ?? '', /placed must be/);
  assert.deepEqual([undefined, {}, { placed: 'yes' }, { placed: { M3: 'on' } }, { placed: { beast: 'on' } }, { placed: { default: 'on', m3: 'off' } }].map((c) => lightPlacedOf(c, 'm3')), ['warn', 'warn', 'warn', 'on', 'warn', 'off']);
  assert.equal(lightCapConfigError({ default: 'on', machines: { lothdesktop: 20, m5: 'off' } }), undefined);
  for (const bad of ['on', [], { cap: 3 }, { default: 3 }, { machines: { m5: 0 } }, { machines: { m5: 1.5 } }]) assert.ok(lightCapConfigError(bad));
});

test('w11172: a check that fetches limits the threads and mapped packs of the index-pack git starts for it', async (t) => {
  const c = cloned(t);
  const other = path.join(c.root, 'other');
  const commit = (dir: string, file: string) => {
    fs.writeFileSync(path.join(dir, file), file);
    c.sh(dir, 'add', '.');
    c.sh(dir, 'commit', '-q', '-m', file);
  };
  c.sh(c.bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  execFileSync('git', ['clone', '-q', c.bare, other]);
  commit(other, 'theirs.txt');
  c.sh(other, 'push', '-q', 'origin', 'HEAD:main');
  commit(c.repo, 'mine.txt');
  const trace = path.join(c.root, 'trace.json');
  const git: GitRun = async (cwd, a, env) => {
    if (a[0] === 'remote' && a[1] === 'get-url') return { code: 0, stdout: 'https://github.com/o/r\n', stderr: '' };
    // git unpacks a download this small unless told to keep the pack. run() adds the limits (server/gitLimits.ts).
    const seen = a.includes('fetch') ? { GIT_TRACE2_EVENT: trace, GIT_TRACE2_CONFIG_PARAMS: 'pack.threads,core.packedgitlimit,core.packedgitwindowsize' } : {};
    return run('git', ['-C', cwd, ...(a.includes('fetch') ? ['-c', 'fetch.unpackLimit=1'] : []), ...a], { env: { ...process.env, ...env, ...seen } });
  };
  await onlyHere(c.dir, git, { files: [], commits: [], commitCount: 0, made: [] });
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; sid: string; argv?: string[]; param?: string; value?: string });
  const packs = events.filter((e) => e.event === 'start' && e.argv?.includes('index-pack'));
  assert.ok(packs.length, 'an index-pack ran');
  for (const p of packs) {
    const has = events.filter((e) => e.event === 'def_param' && e.sid === p.sid).map((e) => `${e.param!.toLowerCase()}=${e.value}`);
    assert.ok(has.includes('pack.threads=2') && has.includes('core.packedgitlimit=1g') && has.includes('core.packedgitwindowsize=64m'), has.join());
  }
});

test('w10659: remotes on this computer do not count as a copy, and an address loses its token', () => {
  for (const u of ['https://github.com/o/r.git', 'ssh://git@github.com/o/r', 'git@github.com:o/r.git']) assert.ok(isNetworkRemote(u), u);
  for (const u of ['/srv/r.git', '../r', 'C:\\r', 'C:/r', 'file:///srv/r', 'http://localhost:3000/o/r', 'ssh://git@127.0.0.1/r', 'git@localhost:r.git', 'http://[::1]/r', '']) assert.ok(!isNetworkRemote(u), u);
  assert.equal(bareRemote('https://x-access-token:abc@github.com/o/r.git'), 'https://github.com/o/r.git');
  assert.equal(bareRemote('https://me:p@ss/w@github.com/o/r.git?token=abc#x'), 'https://github.com/o/r.git');
  assert.ok(isNetworkRemote('https://localhost.example.com/o/r'));
});

const settle = () => new Promise((r) => setTimeout(r, 10));
const waiting = (id: string, folder: string, idleMin: number, over: Partial<SessionInfo> = {}) => worker(id, { machineSandbox: folder, wakeAt: undefined, lastActivityAt: iso(NOW - idleMin * MIN), ...over });

test('w10659: above the limit the highest-numbered waiting worker\'s folder is retired; it resumes in a new one and is told what to clone; at the limit nothing goes', async () => {
  const [a, b, c] = [waiting('a', 'agent1', 60), waiting('b', 'agent3', 300), waiting('c', 'agent2', 120)];
  const sbs = [light('agent1', { sessionIds: ['a'] }), light('agent3', { sessionIds: ['b'] }), light('agent2', { sessionIds: ['c'] })];
  const gone: string[] = [];
  let cap = 3;
  let answer!: () => void;
  const k = kit([a, b, c], sbs, {
    dropLight: async () => assert.fail('the plain delete checks less'),
    lightCap: () => ({ mode: 'on', cap }),
    retireLight: (_m, id) =>
      new Promise((res) => {
        answer = () => {
          gone.push(id);
          sbs.splice(sbs.findIndex((s) => s.id === id), 1);
          res(`Deleted light folder ${id} (/x).${RETIRED_HELD}ffu (https://github.com/o/ffu, branch w1-x at abc)`);
        };
      }),
  });
  assert.ok(!k.p.tick().some((l) => /retiring/.test(l)), 'three folders, limit three');
  cap = 2;
  assert.ok(k.p.tick().some((l) => /retiring the light agent folder pc\/agent3 of b, stopped for 5\.0 h: 3 folders, the limit is 2/.test(l)));
  assert.ok(!k.p.tick().some((l) => /retiring/.test(l)), 'the one going is counted as gone');
  assert.match(k.p.answer(b) ?? '', /checking whether its light agent folder can go/, 'no turn starts in a folder that is going');
  answer();
  await settle();
  assert.deepEqual(gone, ['agent3']);
  assert.equal(b.placeReleased?.retired, 'gone');
  assert.match(k.p.answer(b) ?? '', /new light agent folder/);
  await settle();
  assert.equal(b.placeReleased, undefined);
  const note = movedNote({ id: 'pc' }, b.movedFrom!, { id: b.machineSandbox!, path: '/sb/agent-work/new' });
  assert.match(note, /pc\/agent3 .* is gone: pc had 3 light agent folders/);
  assert.match(note, /https:\/\/github\.com\/o\/ffu, branch w1-x at abc/);
  assert.equal(a.placeReleased, undefined);
  assert.equal(c.placeReleased, undefined);
});

test('w10659: a worker that runs, asks, is due soon, has a message, job or pair run, or stopped just now keeps its folder', async () => {
  const keep: Partial<SessionInfo>[] = [
    { status: 'running' },
    { status: 'idle' },
    { pendingPermissions: [{}] as unknown as SessionInfo['pendingPermissions'] },
    { queuedSend: {} as unknown as SessionInfo['queuedSend'] },
    { wakeAt: iso(NOW + 10 * MIN) },
    { backgroundJobs: [{ type: 'shell', description: 'x' }] },
    { lastActivityAt: iso(NOW - 5 * MIN) },
  ];
  const sessions = keep.map((o, i) => waiting(`k${i}`, `agent${i + 1}`, 300, o));
  const sbs = keep.map((_, i) => light(`agent${i + 1}`, { sessionIds: [`k${i}`] }));
  const k = kit(sessions, sbs, { dropLight: async (_m, id) => assert.fail(id), lightCap: () => ({ mode: 'on', cap: 1 }), retireLight: async (_m, id) => assert.fail(id) });
  assert.ok(!k.p.tick().some((l) => /retiring/.test(l)));
  await settle();
  // The same worker with none of these does lose it.
  const free = kit([waiting('f', 'agent1', 300)], [light('agent1'), light('agent2', { createdAt: iso(NOW) })], { dropLight: async (_m, id) => assert.fail(id), lightCap: () => ({ mode: 'on', cap: 1 }), retireLight: async () => 'Deleted' });
  assert.ok(free.p.tick().some((l) => /retiring the light agent folder pc\/agent1/.test(l)));
  await settle();
});

test('w10659: a refused retire leaves the folder its worker\'s and tries another', async () => {
  const b = waiting('b', 'agent2', 300);
  const c = waiting('c', 'agent1', 200);
  const sbs = [light('agent1', { sessionIds: ['c'] }), light('agent2', { sessionIds: ['b'] }), light('agent3', { createdAt: iso(NOW) })];
  const asked: string[] = [];
  const k = kit([b, c], sbs, {
    dropLight: async (_m, id) => assert.fail(id),
    lightCap: () => ({ mode: 'on', cap: 2 }),
    retireLight: async (_m, id) => {
      asked.push(id);
      if (id !== 'agent2') return `Deleted light folder ${id} (/x).`;
      throw new Error('delete refused: light folder agent2 holds what a new clone would lack (ffu: ignored file(s) nothing builds again: .env); nothing was deleted');
    },
  });
  k.p.tick();
  await settle();
  assert.equal(b.placeReleased, undefined);
  assert.equal(k.p.answer(b), undefined, 'it resumes where it was');
  k.p.tick();
  await settle();
  assert.deepEqual(asked, ['agent2', 'agent1']);
  assert.match(k.p.answer(c) ?? '', /new light agent folder/);
  await settle();
});

test('w10659: a retire with no answer (a portal restart) never lets the plain sweep delete the folder; it is its worker\'s again after a while', async () => {
  let now = NOW;
  const b = waiting('b', 'agent1', 300, { placeReleased: { at: iso(NOW - MIN), sandbox: 'agent1', branch: '', why: 'x', retired: 'asked' } });
  const k = kit([b], [light('agent1', { sessionIds: ['b'] })], { now: () => now, dropLight: async () => assert.fail('open work'), lightCap: () => ({ mode: 'off', cap: 1 }) });
  k.p.tick();
  assert.equal(b.placeReleased?.retired, 'asked');
  assert.match(k.p.answer(b) ?? '', /checking whether its light agent folder can go/, 'the daemon may still be deleting it');
  now += 20 * MIN;
  k.p.tick();
  await settle();
  assert.equal(b.placeReleased, undefined);
});

test('w10659: "warn" and "off" retire nothing, nor does a daemon that cannot check', async () => {
  for (const lightCap of [() => ({ mode: 'warn' as const, cap: 1 }), () => ({ mode: 'off' as const, cap: 1 }), () => undefined]) {
    const s = [waiting('a', 'agent1', 300), waiting('b', 'agent2', 200)];
    const k = kit(s, [light('agent1', { sessionIds: ['a'] }), light('agent2', { sessionIds: ['b'] })], { dropLight: async (_m, id) => assert.fail(id), lightCap, retireLight: async (_m, id) => assert.fail(id) });
    k.p.tick();
    await settle();
    assert.ok(s.every((x) => !x.placeReleased));
  }
});

test('w10659: with real git: a tip only the remote lists (a merged pull request) is pushed, a newer commit is not, and a detached one counts', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-light-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const bare = path.join(root, 'r.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const repo = path.join(dir, 'r');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'ignore' });
  sh(repo, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'target/\n.env\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'one');
  sh(repo, 'push', '-q', 'origin', 'main');
  // The bare repo answers under a network address, as GitHub would.
  const git: GitRun = async (cwd, args) => {
    try {
      const stdout = args[0] === 'remote' && args[1] === 'get-url' ? 'https://tok@github.com/o/r.git\n' : execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, stdout, stderr: '' };
    } catch (e) {
      return { code: (e as { status?: number }).status ?? 1, stdout: '', stderr: String((e as { stderr?: string }).stderr ?? '') };
    }
  };
  sh(repo, 'checkout', '-q', '-b', 'w1');
  sh(repo, 'commit', '-q', '--allow-empty', '-m', 'two');
  assert.deepEqual(await unsavedWork(dir, git), ['r: 1 commit(s) its remotes do not have now']);
  sh(repo, 'push', '-q', 'origin', 'w1:refs/pull/7/head');
  assert.deepEqual(await unsavedWork(dir, git), []);
  const local: GitRun = (cwd, args) => (args[1] === 'get-url' ? Promise.resolve({ code: 0, stdout: `${bare}\n`, stderr: '' }) : git(cwd, args));
  assert.deepEqual(await unsavedWork(dir, local), ['r: 2 commit(s) its remotes do not have now'], 'a remote on this computer is not asked, so nothing is known to be saved');
  sh(repo, 'checkout', '-q', '--detach');
  sh(repo, 'commit', '-q', '--allow-empty', '-m', 'three');
  assert.deepEqual(await unsavedWork(dir, git), ['r: 1 commit(s) its remotes do not have now']);
  sh(repo, 'checkout', '-q', 'w1');

  fs.mkdirSync(path.join(repo, 'target'));
  fs.writeFileSync(path.join(repo, 'target', 'x.o'), '');
  fs.mkdirSync(path.join(dir, 'Inbox'));
  fs.writeFileSync(path.join(dir, 'Inbox', 'att_abcdef123456-save.zip'), '');
  assert.deepEqual(await onlyHere(dir, git), [], 'build output and attachments may go');
  assert.match((await onlyHere(dir, local)).join('\n'), /not a remote it can be cloned from again/);
  fs.writeFileSync(path.join(repo, '.env'), 'x');
  fs.writeFileSync(path.join(dir, 'notes.md'), 'x');
  sh(repo, 'worktree', 'add', '-q', path.join(root, 'wt'), 'main');
  const only = await onlyHere(dir, git);
  assert.match(only.join('\n'), /outside any repository: notes\.md\nr: ignored file\(s\) nothing builds again: \.env\nr: it has 1 linked worktree/);
  assert.deepEqual(await looseFiles(dir, [repo]), { loose: ['notes.md'], hidden: [] });
  const lf = new LightFolders({ root: () => root, git });
  await assert.rejects(lf.remove('agent1', { retire: true }), /^Error: delete refused: light folder agent1 holds what a new clone would lack/);
  fs.rmSync(path.join(dir, 'notes.md'));
  fs.rmSync(path.join(repo, '.env'));
  sh(repo, 'worktree', 'remove', path.join(root, 'wt'));
  await assert.rejects(lf.remove('agent1', { retire: true, busy: () => 1 }), /delete refused: 1 agent\(s\) run/);
  assert.match(await lf.remove('agent1', { retire: true }), /^Deleted light folder agent1 .* It held: r \(https:\/\/github\.com\/o\/r\.git, branch w1 at [0-9a-f]{40}\)$/);
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), []);
});

test('w10659: a folder that went while nobody answered is never resumed in; one just asked about, or on a computer that lists none, waits', async () => {
  const asked = (min: number) => ({ placeReleased: { at: iso(NOW - min * MIN), sandbox: 'agent1', branch: '', why: 'x', retired: 'asked' as const } });
  const other = light('agent2', { createdAt: iso(NOW - 600 * MIN) });
  const on = { lightCap: () => ({ mode: 'on' as const, cap: 9 }) };
  const gone = waiting('a', 'agent1', 300, asked(1));
  kit([gone], [other], on).p.tick();
  assert.equal(gone.placeReleased?.retired, 'gone');
  const reused = waiting('b', 'agent1', 300, asked(5));
  kit([reused], [light('agent1', { createdAt: iso(NOW - MIN) })], on).p.tick();
  assert.equal(reused.placeReleased?.retired, 'gone', 'the id is another worker\'s folder now');
  const unread = waiting('c', 'agent1', 300, asked(1));
  kit([unread], [], on).p.tick();
  assert.equal(unread.placeReleased?.retired, 'asked');
  // Nothing recorded at all: the save was lost, or a person deleted the folder.
  const lost = waiting('d', 'agent1', 300);
  const k = kit([lost], [other], on);
  k.p.tick();
  assert.equal(lost.placeReleased?.retired, 'gone');
  assert.match(k.p.answer(lost) ?? '', /new light agent folder/);
  await settle();
  assert.match(movedNote({ id: 'pc' }, lost.movedFrom!, { id: 'agent3', path: '/n' }), /was not recorded: clone what you need/);
  for (const [s, sbs] of [[waiting('e', 'agent1', 300), []], [waiting('f', 'agent1', 5), [other]], [waiting('g', 'agent1', 300, { status: 'idle' }), [other]]] as const) {
    kit([s], [...sbs], on).p.tick();
    assert.equal(s.placeReleased, undefined, s.id);
  }
  for (const lightCap of [() => undefined, () => ({ mode: 'off' as const, cap: 9 })]) {
    const s = waiting('h', 'agent1', 300);
    kit([s], [other], { lightCap }).p.tick();
    assert.equal(s.placeReleased, undefined, 'limit off, or a daemon that cannot retire: nothing changes');
  }
});

test('w10659: no folder goes with a pair run, a Live view or an old host in it, and at most two go at once', async () => {
  const cap = { lightCap: () => ({ mode: 'on' as const, cap: 1 }), dropLight: async (_m: string, id: string) => assert.fail(id) };
  const two = () => [light('agent1', { sessionIds: ['a'] }), light('agent9', { createdAt: iso(NOW) })];
  for (const hold of [{ pairHold: () => 'its pair run' }, { liveHold: () => 'its Live view' }]) {
    const k = kit([waiting('a', 'agent1', 300)], two(), { ...cap, ...hold, retireLight: async (_m, id) => assert.fail(id) });
    assert.ok(!k.p.tick().some((l) => /retiring/.test(l)), Object.keys(hold)[0]);
  }
  const lingering = two();
  lingering[0]!.lingering = [{ sessionId: 'old', pid: 1, since: iso(NOW) }];
  assert.ok(!kit([waiting('a', 'agent1', 300)], lingering, { ...cap, retireLight: async (_m, id) => assert.fail(id) }).p.tick().some((l) => /retiring/.test(l)));
  const many = [1, 2, 3, 4, 5].map((n) => waiting(`m${n}`, `agent${n}`, 300 + n));
  const k = kit(many, many.map((s) => light(s.machineSandbox!, { sessionIds: [s.id] })), { ...cap, retireLight: () => new Promise(() => undefined) });
  assert.equal(k.p.tick().filter((l) => /retiring/.test(l)).length, 2);
  assert.equal(k.p.tick().filter((l) => /retiring/.test(l)).length, 0);
});

/** A light folder `agent1` with a pushed clone `r` in it, whose remote is a bare repo that answers under a network address. */
function cloned(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-light-git-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const bare = path.join(root, 'r.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const repo = path.join(dir, 'r');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'ignore' });
  sh(repo, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\nnode_modules/\nscratch/\ntarget/\ncoverage/\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-q', '-m', 'one');
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
  const git: GitRun = async (cwd, args, env) => {
    if (args[0] === 'remote' && args[1] === 'get-url') return { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' };
    return run('git', ['-C', cwd, ...args], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  };
  const write = (rel: string, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  return { root, bare, dir, repo, sh, git, write };
}

/** A light folder `agent1` with no repository in it, so no git runs. */
function plainFolder(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-light-loose-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const write = (rel: string, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  return { root, dir, write, lf: new LightFolders({ root: () => root, git: async () => assert.fail('no repository'), places: async () => [] }) };
}

test('w10897: a waiting worker\'s loose files are copied to its temp folder before its folder goes, and stay when anything else keeps it', async (t) => {
  const c = plainFolder(t);
  const { lf } = c;
  const to = path.join(c.root, 'ffa-a');
  const retire = (o: { warn?: boolean; busy?: () => number } = {}) => lf.remove('agent1', { retire: true, loose: { to, warn: !!o.warn }, ...(o.busy ? { busy: o.busy } : {}) });
  c.write('notes.md', 'n1');
  c.write('look/a/b/c/d/e/x.png', 'png');
  const all = () => ['notes.md', 'look/a/b/c/d/e/x.png'].every((f) => fs.existsSync(path.join(c.dir, f)));
  await assert.rejects(retire({ warn: true }), /holds what a new clone would lack .*would copy 2 file\(s\), 0\.0 MB, to .*ffa-a: lightFolderCap loose "warn"/);
  assert.ok(all() && !fs.existsSync(to), 'warn copies and deletes nothing');
  await assert.rejects(lf.remove('agent1', { retire: true }), /outside any repository/, 'not asked: refused as before');

  // A bare repository no scan for clones lists.
  for (const n of ['HEAD', 'objects/x', 'refs/x']) c.write(`bare/${n}`);
  await assert.rejects(retire(), /outside any repository: .*; repositories inside others or in build output: bare/);
  fs.rmSync(path.join(c.dir, 'bare'), { recursive: true });
  // An agent starts, or a file is written, while they are copied.
  let asked = 0;
  await assert.rejects(retire({ busy: () => (asked++ ? 1 : 0) }), /1 agent\(s\) run/);
  // The first ask is just before the copy; what is written then is not in the state taken before.
  await assert.rejects(retire({ busy: () => (c.write('late.md'), 0) }), /changed while they were copied/);
  assert.ok(all() && fs.existsSync(path.join(c.dir, 'late.md')), 'the folder is back as it was');
  assert.deepEqual(fs.readdirSync(to), [], 'a refusal leaves no copy');
  assert.deepEqual(fs.readdirSync(path.dirname(c.dir)), ['agent1']);
  fs.rmSync(path.join(c.dir, 'late.md'));

  fs.mkdirSync(path.join(to, 'from-agent1'));
  const text = await retire();
  const at = /It held: 2 file\(s\) outside any repository, copied to (.*from-agent1-\d+)$/.exec(text)?.[1];
  assert.ok(at, text);
  assert.equal(fs.readFileSync(path.join(at, 'notes.md'), 'utf8'), 'n1');
  assert.equal(fs.readFileSync(path.join(at, 'look/a/b/c/d/e/x.png'), 'utf8'), 'png');
  assert.ok(!fs.existsSync(c.dir));
});

test('w10897: what a tool folder holds of the worker is copied or keeps the folder, and the last look before the move counts', async (t) => {
  const c = plainFolder(t);
  const to = path.join(c.root, 'ffa-a');
  let step = 0;
  let late = () => {};
  let lent: { why: string } | undefined;
  const lf = new LightFolders({
    root: () => c.root,
    git: async () => assert.fail('no repository'),
    places: async () => (step++ ? late() : undefined, []),
    borrowers: { of: async () => (step ? lent : undefined) } as never,
  });
  const retire = () => ((step = 0), lf.remove('agent1', { retire: true, loose: { to, warn: false } }));
  for (const f of ['proj/main.rs', 'proj/.cargo/config.toml', 'proj/.cargo/notes/n.md', 'proj/.cargo/registry/src/lib.rs', 'proj/.cargo/env.sh', 'proj/.cargo/tmp/x', 'out/CACHEDIR.TAG', 'out/bench.csv', 'out/a.rlib']) c.write(f);
  const listed = ['proj/main.rs', 'proj/.cargo/config.toml', 'proj/.cargo/notes/n.md', 'out/bench.csv'].map((f) => path.normalize(f)).sort();
  assert.deepEqual((await looseFiles(c.dir, [], 50)).loose.sort(), listed);
  c.write('repo/.git/HEAD');
  c.write('repo/.cargo/config.toml');
  assert.deepEqual((await looseFiles(c.dir, [path.join(c.dir, 'repo')], 50)).loose.sort(), listed, 'a repository has its own check');
  fs.rmSync(path.join(c.dir, 'repo'), { recursive: true });
  for (const at of ['mine', 'tmp/mine']) {
    c.write(`a/b/c/d/e/.cargo/${at}/.git/HEAD`);
    await assert.rejects(retire(), /repositories inside others or in build output: .*mine/);
    fs.rmSync(path.join(c.dir, 'a'), { recursive: true });
  }

  late = () => c.write('late.md');
  await assert.rejects(retire(), /changed while they were copied/, 'written after the second look');
  fs.rmSync(path.join(c.dir, 'late.md'));
  for (const at of ['late', 'a/b/c/d/e/late']) {
    late = () => c.write(`${at}/.git/HEAD`);
    await assert.rejects(retire(), /changed while they were copied/, 'cloned after the second look');
    fs.rmSync(path.join(c.dir, at.split('/')[0]!), { recursive: true });
  }
  late = () => {};
  lent = { why: 'a clone elsewhere borrows from it' };
  await assert.rejects(retire(), /borrows from it/);
  assert.deepEqual(fs.readdirSync(to), []);
  lent = undefined;
  assert.match(await retire(), /It held: 4 file/);
  assert.ok(listed.every((f) => fs.existsSync(path.join(to, 'from-agent1', f))));
});

test('w10897: a folder that is listed but cannot be opened by its name keeps the folder', async (t) => {
  const c = plainFolder(t);
  c.write('note.md');
  if (process.platform === 'linux') {
    // A name that is not UTF-8: listed under a replacement name, which opens nothing.
    const odd = Buffer.concat([Buffer.from(`${c.dir}/odd`), Buffer.from([0xff])]);
    fs.mkdirSync(odd);
    fs.writeFileSync(Buffer.concat([odd, Buffer.from('/work.md')]), 'x');
  } else {
    // Windows does the same for half a surrogate pair, which Node cannot make; macOS takes neither.
    c.write('odd/work.md');
    const gone = (d: unknown) => {
      if (path.basename(String(d)) === 'odd') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const [sync, later] = [fs.readdirSync, fs.promises.readdir] as ((...a: unknown[]) => never)[];
    t.mock.method(fs, 'readdirSync', ((...a: unknown[]) => (gone(a[0]), sync!(...a))) as never);
    t.mock.method(fs.promises, 'readdir', (async (...a: unknown[]) => (gone(a[0]), later!(...a))) as never);
  }
  const found = await looseFiles(c.dir, [], 50);
  assert.equal(found.unread, true);
  assert.equal(scanRepos(c.dir).unsure.length, 1);
  assert.deepEqual(scanRepos(path.join(c.dir, 'gone')), { repos: [], unsure: [] });
  await assert.rejects(c.lf.remove('agent1', { retire: true, loose: { to: path.join(c.root, 'ffa-a'), warn: false } }), /delete refused/);
  assert.ok(fs.existsSync(path.join(c.dir, 'note.md')) && !fs.existsSync(path.join(c.root, 'ffa-a')));
});

test('w10897: removing a copy leaves a file that is not the copied one', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-pinned-copy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const n of ['mine.md', 'copied.md']) fs.writeFileSync(path.join(root, n), 'abc');
  const st = fs.statSync(path.join(root, 'copied.md'));
  await pinnedOps(root, root, {}, [
    { op: 'remove', name: 'mine.md', only: { size: 9, mtimeMs: st.mtimeMs } },
    { op: 'remove', name: 'copied.md', only: { size: 3, mtimeMs: st.mtimeMs } },
  ]);
  assert.deepEqual(fs.readdirSync(root), ['mine.md']);
});

test('w10897: a pinned copy takes only the file that was looked at, never over another or into a link', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-pinned-copy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const from = path.join(root, 'a.txt');
  fs.writeFileSync(from, 'one');
  const st = fs.lstatSync(from);
  const copy = (to: string, over: { size?: number; from?: string } = {}) => pinnedOps(root, path.join(root, to), { make: true }, [{ op: 'copy', name: 'a.txt', from, size: st.size, mtimeMs: st.mtimeMs, ...over }]);
  await copy('good');
  assert.equal(fs.readFileSync(path.join(root, 'good', 'a.txt'), 'utf8'), 'one');
  assert.equal(Math.round(fs.statSync(path.join(root, 'good', 'a.txt')).mtimeMs), Math.round(st.mtimeMs));
  await assert.rejects(copy('grown', { size: 2 }), /changed while it was copied/);
  await assert.rejects(copy('folder', { from: root }));
  fs.mkdirSync(path.join(root, 'full'));
  fs.writeFileSync(path.join(root, 'full', 'a.txt'), 'mine');
  await assert.rejects(copy('full'), /is there already/);
  assert.equal(fs.readFileSync(path.join(root, 'full', 'a.txt'), 'utf8'), 'mine');
  fs.mkdirSync(path.join(root, 'else'));
  fs.symlinkSync(path.join(root, 'else'), path.join(root, 'link'), 'junction');
  await assert.rejects(copy('link/in'), /is a link or a junction/);
  assert.deepEqual(['full', 'grown', 'else'].map((d) => fs.readdirSync(path.join(root, d))), [['a.txt'], [], []]);
});

test('w10897: a link among loose files, too many bytes, or a temp folder that is a link keeps the folder', async (t) => {
  const c = plainFolder(t);
  const { lf } = c;
  const to = path.join(c.root, 'ffa-a');
  const other = path.join(c.root, 'other');
  fs.mkdirSync(other);
  c.write('notes.md');
  const retire = () => lf.remove('agent1', { retire: true, loose: { to, warn: false } });
  const unlink = (p: string) => (process.platform === 'win32' ? fs.rmdirSync(p) : fs.unlinkSync(p));
  // Another program swaps a folder of the copy for a link before the copy is taken back.
  c.write('look/x.png');
  fs.mkdirSync(path.join(other, 'in'));
  fs.writeFileSync(path.join(other, 'in', 'x.png'), 'theirs');
  let asked = 0;
  const swap = () => {
    if (!asked++) return 0;
    fs.renameSync(path.join(to, 'from-agent1', 'look'), path.join(c.root, 'aside'));
    fs.symlinkSync(path.join(other, 'in'), path.join(to, 'from-agent1', 'look'), 'junction');
    return 1;
  };
  await assert.rejects(lf.remove('agent1', { retire: true, loose: { to, warn: false }, busy: swap }), /1 agent\(s\) run/);
  assert.equal(fs.readFileSync(path.join(other, 'in', 'x.png'), 'utf8'), 'theirs', 'nothing behind the link was removed');
  fs.rmSync(to, { recursive: true, force: true });
  fs.rmSync(path.join(other, 'in'), { recursive: true });
  fs.rmSync(path.join(c.dir, 'look'), { recursive: true });
  fs.symlinkSync(other, to, 'junction');
  await assert.rejects(retire(), /not copied: .*is a link or a junction/);
  assert.deepEqual(fs.readdirSync(other), []);
  unlink(to);
  fs.symlinkSync(other, path.join(c.dir, 'link'), 'junction');
  await assert.rejects(retire(), /not copied: link is a link/);
  unlink(path.join(c.dir, 'link'));
  c.write('big.bin');
  fs.truncateSync(path.join(c.dir, 'big.bin'), 201e6);
  await assert.rejects(retire(), /not copied: 201 MB, more than 200/);
  assert.ok(fs.existsSync(path.join(c.dir, 'notes.md')));
});

test('w10897: the portal names the worker for its loose files only when it waits there alone, and its note says where they are', async () => {
  const run = async (n: number, loose: 'off' | 'warn' | 'on') => {
    const asked: unknown[] = [];
    const s = ['a', 'b'].slice(0, n).map((id) => waiting(id, 'agent2', 300));
    const k = kit(s, [light('agent1', { createdAt: iso(NOW) }), light('agent2', { sessionIds: s.map((x) => x.id) })], {
      lightCap: () => ({ mode: 'on', cap: 1, loose }),
      dropLight: async (_m, id) => assert.fail(id),
      retireLight: async (_m, id, l) => (asked.push(l), `Deleted light folder ${id} (/x).${RETIRED_HELD}1 file(s) outside any repository, copied to /t/ffa-a/from-agent2`),
    });
    k.p.tick();
    await settle();
    return { asked, s, k };
  };
  assert.deepEqual((await run(1, 'off')).asked, [undefined]);
  assert.deepEqual((await run(2, 'on')).asked, [undefined]);
  assert.deepEqual((await run(1, 'warn')).asked, [{ session: 'a', mode: 'warn' }]);
  const { asked, s } = await run(1, 'on');
  assert.deepEqual(asked, [{ session: 'a', mode: 'on' }]);
  assert.match(s[0]!.placeReleased?.held ?? '', /copied to \/t\/ffa-a\/from-agent2/);
});

const LOSSES: [string, RegExp, (c: ReturnType<typeof cloned>) => void][] = [
  ['a submodule', /submodules|repositories inside others/, ({ repo, bare, sh }) => (sh(repo, 'submodule', 'add', '-q', bare, 'sub'), sh(repo, 'commit', '-q', '-m', 'sub'), sh(repo, 'push', '-q', 'origin', 'main'))],
  ['a clone in an ignored folder', /repositories inside others.*scratch.other/, ({ repo }) => void execFileSync('git', ['init', '-q', path.join(repo, 'scratch', 'other')])],
  ['a clone deep in build output', /repositories inside others.*deep/, ({ dir }) => void execFileSync('git', ['init', '-q', path.join(dir, 'node_modules', 'x', 'y', 'deep')])],
  ['a note in an ignored build folder', /nothing builds again: build\/notes\.md/, ({ write }) => write('r/build/notes.md')],
  ['a .env in an ignored build folder', /nothing builds again: build[\\/]x[\\/]\.env/, ({ write }) => write('r/build/x/.env')],
  ['an own file in Inbox', /outside any repository: Inbox.mine\.txt/, ({ write }) => write('Inbox/mine.txt')],
  ['an edit git was told to assume away', /told to ignore changes in: a\.txt/, ({ repo, sh, write }) => (sh(repo, 'update-index', '--assume-unchanged', 'a.txt'), write('r/a.txt', 'mine'))],
  ['an edit under skip-worktree', /told to ignore changes in: a\.txt/, ({ repo, sh, write }) => (sh(repo, 'update-index', '--skip-worktree', 'a.txt'), write('r/a.txt', 'mine'))],
  ['a rebase that stopped', /unfinished git operation \(rebase-merge/, ({ repo }) => fs.mkdirSync(path.join(repo, '.git', 'rebase-merge'))],
  ['a commit only a local tag holds', /1 commit\(s\) its remotes do not have now/, ({ repo, sh }) => (sh(repo, 'checkout', '-q', '--detach'), sh(repo, 'commit', '-q', '--allow-empty', '-m', 'x'), sh(repo, 'tag', 'keep'), sh(repo, 'checkout', '-q', 'main'))],
  ['a pushed branch the remote dropped unmerged', /1 commit\(s\) its remotes do not have now/, ({ repo, bare, sh }) => (sh(repo, 'checkout', '-q', '-b', 'w2'), sh(repo, 'commit', '-q', '--allow-empty', '-m', 'x'), sh(repo, 'push', '-q', 'origin', 'w2'), sh(bare, 'branch', '-D', 'w2'))],
  ['a commit only a backup ref holds', /1 commit\(s\) its remotes do not have now/, ({ repo, sh }) => (sh(repo, 'commit', '-q', '--allow-empty', '-m', 'x'), sh(repo, 'update-ref', 'refs/backup/x', 'HEAD'), sh(repo, 'reset', '-q', '--hard', 'HEAD~1'))],
  ['a commit only a ref named like the stash holds', /1 commit\(s\) its remotes do not have now/, ({ repo, sh }) => (sh(repo, 'commit', '-q', '--allow-empty', '-m', 'x'), sh(repo, 'update-ref', 'refs/stash-old', 'HEAD'), sh(repo, 'reset', '-q', '--hard', 'HEAD~1'))],
  ['a git note', /1 commit\(s\) its remotes do not have now/, ({ repo, sh }) => void sh(repo, 'notes', 'add', '-m', 'x')],
  ['a benchmark at the top of target', /nothing builds again: target\/bench\.csv/, ({ write }) => (write('r/target/debug/x.json'), write('r/target/bench.csv'))],
  ['data in an ignored build folder', /nothing builds again: build[\\/]out[\\/]run\.jsonl/, ({ write }) => write('r/build/out/run.jsonl')],
  ['findings in a Library outside a repository', /outside any repository: Library/, ({ write }) => write('Library/findings.md')],
  ['data in a .cache outside a repository', /outside any repository: \.cache/, ({ write }) => write('.cache/data.csv')],
];
for (const [what, why, make] of LOSSES) {
  test(`w10659: with real git: a folder with ${what} is not retired, and is whole after`, async (t) => {
    const c = cloned(t);
    assert.deepEqual(await onlyHere(c.dir, c.git), [], 'clean before');
    make(c);
    const before = fs.readdirSync(c.dir, { recursive: true }).length;
    await assert.rejects(new LightFolders({ root: () => c.root, git: c.git }).remove('agent1', { retire: true }), (e: Error) => /^delete refused: /.test(e.message) && why.test(e.message));
    assert.ok(fs.readdirSync(c.dir, { recursive: true }).length >= before);
  });
}

test('w10659: with real git: build output, a merged branch behind main and a sparse checkout do not keep a folder', async (t) => {
  const c = cloned(t);
  c.write('r/build/x.o');
  c.write('r/target/.rustc_info.json');
  c.write('r/target/debug/x.json');
  c.write('r/coverage/lcov.json');
  c.write('target-ffu/CACHEDIR.TAG');
  c.write('target-ffu/debug/x.json');
  c.write('r/node_modules/p/README.md');
  c.write('Inbox/.gitignore', '*');
  c.sh(c.repo, 'branch', 'old');
  c.sh(c.repo, 'commit', '-q', '--allow-empty', '-m', 'two');
  c.sh(c.repo, 'push', '-q', 'origin', 'main');
  c.sh(c.repo, 'update-index', '--skip-worktree', 'a.txt');
  fs.rmSync(path.join(c.repo, 'a.txt'));
  assert.deepEqual(await onlyHere(c.dir, c.git), []);
});

test('w10659: a git call that fails is never read as clean', async (t) => {
  const c = cloned(t);
  for (const [args, plain] of [[['stash', 'list'], true], [['rev-parse', '--verify', '--quiet', 'HEAD'], true], [['status', '--porcelain', '--ignored'], false], [['ls-files', '-v'], false], [['ls-remote'], false], [['for-each-ref'], false], [['rev-parse', '--absolute-git-dir'], false], [['worktree', 'list'], false]] as [string[], boolean][]) {
    const failing: GitRun = async (cwd, a) => (args.every((x, i) => a[i] === x) ? { code: 124, stdout: '', stderr: 'timed out' } : c.git(cwd, a));
    if (plain) assert.equal((await unsavedWork(c.dir, failing)).length, 1, args.join(' '));
    else assert.ok((await onlyHere(c.dir, failing)).length, args.join(' '));
    await assert.rejects(new LightFolders({ root: () => c.root, git: failing }).remove('agent1', { retire: true }), /delete refused/, args.join(' '));
  }
  assert.ok(fs.existsSync(c.repo));
});

test('w10659: a delete cut short leaves no folder under its name, and the next daemon start removes the rest', async (t) => {
  const c = cloned(t);
  const at = path.join(c.root, LIGHT_DIR);
  const lf = new LightFolders({ root: () => c.root, git: c.git });
  let seen: string[] = [];
  const watch = new LightFolders({ root: () => c.root, git: c.git, onChange: () => setImmediate(() => (seen = seen.length ? seen : fs.readdirSync(at))) });
  await watch.remove('agent1', { retire: true });
  assert.ok(!seen.includes('agent1'), `renamed before anything in it goes: ${seen.join(', ')}`);
  fs.mkdirSync(path.join(at, '.trash-agent1-123', 'half'), { recursive: true });
  fs.mkdirSync(path.join(at, 'agent2'));
  assert.deepEqual(lf.list().map((s) => s.id), ['agent2']);
  assert.deepEqual(await lf.emptyTrash(), [path.join(at, '.trash-agent1-123')]);
  assert.deepEqual(fs.readdirSync(at), ['agent2']);
});

test('w10659: a folder being deleted keeps its id: it is listed as deleting, and no new folder gets it before it is gone', async (t) => {
  const c = cloned(t);
  let during: unknown;
  let second = '';
  const lf: LightFolders = new LightFolders({
    root: () => c.root,
    git: c.git,
    places: async () => [],
    onChange: () => {
      if (during) return;
      during = lf.list().map((s) => [s.id, s.status]);
      try {
        lf.create('agent1');
      } catch (e) {
        second = (e as Error).message;
      }
    },
  });
  await lf.remove('agent1', { retire: true });
  assert.deepEqual(during, [['agent1', 'deleting']]);
  assert.match(second, /still being deleted/);
  assert.deepEqual(lf.list(), []);
  assert.match(lf.create('agent1'), /^Made/);
});

test('w10659: a folder a program runs in is never deleted; unread, a retire and a delete over what is unsaved refuse', async (t) => {
  const c = cloned(t);
  const at = (places: () => Promise<{ pid: number; cwd?: string; exe?: string }[] | undefined>) => new LightFolders({ root: () => c.root, git: c.git, places });
  for (const p of [{ pid: 7, cwd: c.repo }, { pid: 7, cwd: c.dir }, { pid: 7, exe: path.join(c.dir, 'bin', 'x') }]) {
    await assert.rejects(at(async () => [p]).remove('agent1', { retire: true }), /^Error: delete refused: 1 program\(s\) run in light folder agent1 now \(pid 7\)/);
    await assert.rejects(at(async () => [p]).remove('agent1'), /delete refused: 1 program/);
  }
  await assert.rejects(at(async () => undefined).remove('agent1', { retire: true }), /delete refused: the programs running/);
  await assert.rejects(at(async () => undefined).remove('agent1', { over: true }), /delete refused: the programs running/);
  assert.ok(fs.existsSync(c.repo));
  assert.match(await at(async () => [{ pid: 8, cwd: `${c.dir}0` }, { pid: 9 }]).remove('agent1', { retire: true }), /^Deleted/, 'agent10 is another folder');
});

test('w10659: a real process whose working folder is in it keeps a light folder', { skip: process.platform === 'win32' }, async (t) => {
  const c = cloned(t);
  const odd = path.join(c.dir, 'é');
  fs.mkdirSync(odd);
  const child = spawn('sleep', ['60'], { cwd: odd, stdio: 'ignore' });
  t.after(() => child.kill());
  await once(child, 'spawn');
  await assert.rejects(new LightFolders({ root: () => c.root, git: c.git }).remove('agent1', { retire: true }), new RegExp(`delete refused: 1 program\\(s\\) .*pid ${child.pid}`));
  const seen = (await procPlaces())?.find((p) => p.pid === child.pid)?.cwd;
  assert.deepEqual(processesIn(odd, [{ pid: 1, cwd: seen }]), [1], 'a name that is not ASCII');
});

test('w10659: where a program runs is compared as each OS names folders', () => {
  const at = (cwd: string) => [{ pid: 1, cwd }];
  assert.deepEqual(processesIn('D:\\w\\agent1', at('d:/W/Agent1/r'), 'win32'), [1]);
  assert.deepEqual(processesIn('/w/agent1', at('/W/Agent1/r'), 'darwin'), [1]);
  assert.deepEqual(processesIn('/w/agent1', at('/W/Agent1/r'), 'linux'), []);
  assert.deepEqual(processesIn('/w/agent1', at('/w/agent12'), 'linux'), []);
});

test('w10659: a worker with no check-in goes first, then the one whose check-in is farthest off', () => {
  const sent: string[] = [];
  const wake = (min: number) => ({ wakeAt: iso(NOW + min * MIN) });
  const all = [waiting('a', 'agent1', 900, wake(5)), waiting('b', 'agent2', 800, wake(500)), waiting('c', 'agent3', 300), waiting('d', 'agent4', 400)];
  const k = kit(all, all.map((s) => light(s.machineSandbox!, { sessionIds: [s.id] })), { lightCap: () => ({ mode: 'on', cap: 1 }), dropLight: async (_m, id) => assert.fail(id), retireLight: async (_m, id) => (sent.push(id), `Deleted light folder ${id}`) });
  k.p.tick();
  assert.deepEqual(sent, ['agent4', 'agent3']);
});

test('w10659: a worker released before a folder was made holds nothing in it, whatever it has ahead', () => {
  const sb = light('agent1', { createdAt: iso(NOW - 60 * MIN) });
  const before = { placeReleased: { at: iso(NOW - 120 * MIN), sandbox: 'agent1', branch: '', why: 'x' }, wakeAt: iso(NOW + MIN) };
  const s = waiting('a', 'agent1', 300, before);
  assert.equal(leftLightFolder(s, false, NOW, sb), true);
  assert.equal(leftLightFolder(s, false, NOW), false);
  assert.equal(leftLightFolder(s, true, NOW, sb), false, 'live');
});

test('w10659: folders that cannot be read are listed as they last were, and a delete is refused; none made yet is none', async (t) => {
  const c = cloned(t);
  const lf = new LightFolders({ root: () => c.root, git: c.git, places: async () => [] });
  const before = lf.list();
  assert.equal(before.length, 1);
  const away = `${c.root}-away`;
  fs.renameSync(c.root, away);
  try {
    assert.deepEqual(lf.list(), before, 'the root is away');
    await assert.rejects(lf.remove('agent1', { retire: true }), /^Error: delete refused: .* could not be read/);
    await assert.rejects(lf.remove('agent1'), /^Error: delete refused: .* could not be read/);
    assert.throws(() => lf.create('agent2'), /cannot be read now/);
    assert.ok(!fs.existsSync(c.root));
  } finally {
    fs.renameSync(away, c.root);
  }
  assert.deepEqual(lf.list(), before);
  assert.match(await lf.remove('agent2'), /nothing to delete/);
  fs.rmSync(path.join(c.root, LIGHT_DIR), { recursive: true });
  assert.deepEqual(lf.list(), []);
});

test('w10659: a second delete while the first runs is an error, so nobody takes the id for free', async (t) => {
  const c = cloned(t);
  let second: Promise<string> | undefined;
  const lf: LightFolders = new LightFolders({ root: () => c.root, git: c.git, places: async () => [], onChange: () => void (second ??= lf.remove('agent1')).catch(() => undefined) });
  await lf.remove('agent1');
  await assert.rejects(second!, /being deleted already/);
});

test('w10659: a worker whose folder was taken for gone holds it when it is listed again, unless it is another worker\'s now', async () => {
  const on = { lightCap: () => ({ mode: 'on' as const, cap: 9 }), dropLight: async (_m: string, id: string) => assert.fail(id) };
  const gone = (min: number) => ({ placeReleased: { at: iso(NOW - min * MIN), sandbox: 'agent1', branch: '', why: 'x', retired: 'gone' as const } });
  const old = () => light('agent1', { createdAt: iso(NOW - 600 * MIN) });
  const back = waiting('a', 'agent1', 300, gone(60));
  const k = kit([back], [old()], on);
  k.p.tick();
  assert.equal(back.placeReleased, undefined);
  const resumed = waiting('b', 'agent1', 300, gone(60));
  const r = kit([resumed], [old()], on);
  assert.equal(r.p.answer(resumed), undefined, 'a message before the pass finds its own folder too');
  assert.deepEqual(r.made, []);
  const early = waiting('c', 'agent1', 300, gone(1));
  const e = kit([early], [old()], on);
  e.p.tick();
  assert.match(e.p.answer(early) ?? '', /waiting to see whether/);
  assert.deepEqual(e.made, []);
  assert.equal(early.placeReleased?.retired, 'gone', 'a list from before the delete may still say so');
  const sure = waiting('f', 'agent1', 300, gone(60));
  sure.placeReleased!.deleted = true;
  const dropped: string[] = [];
  const f = kit([sure], [old()], { ...on, dropLight: async (_m, id) => dropped.push(id) });
  f.p.tick();
  assert.equal(sure.placeReleased?.retired, 'gone', 'its daemon deleted it: this one is another');
  assert.deepEqual(dropped, ['agent1']);
  const taken = waiting('d', 'agent1', 300, gone(60));
  kit([taken, waiting('e', 'agent1', 5)], [old()], on).p.tick();
  assert.equal(taken.placeReleased?.retired, 'gone');
});

test('w10659: a list with only a folder being deleted in it says nothing about the others', () => {
  const s = waiting('a', 'agent1', 300);
  kit([s], [light('agent2', { createdAt: iso(NOW - 600 * MIN), status: 'deleting' })], { lightCap: () => ({ mode: 'on', cap: 9 }) }).p.tick();
  assert.equal(s.placeReleased, undefined);
});

test('w11147: commits that only the remote\'s newest trunk holds are told from commits alone; the files of its history are never fetched', async (t) => {
  const c = cloned(t);
  const other = path.join(c.root, '..', `${path.basename(c.root)}-other`);
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  c.sh(c.bare, 'config', 'uploadpack.allowFilter', 'true');
  c.sh(c.bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const commit = (dir: string, file: string) => {
    fs.writeFileSync(path.join(dir, file), file);
    c.sh(dir, 'add', '.');
    c.sh(dir, 'commit', '-q', '-m', file);
  };
  // A commit made here, merged on the remote from elsewhere: this clone does not know the trunk has it.
  commit(c.repo, 'mine.txt');
  execFileSync('git', ['clone', '-q', c.repo, other]);
  commit(other, 'big.bin');
  c.sh(other, 'push', '-q', c.bare, 'HEAD:main');
  const fetches: { args: string[]; timedOut?: boolean }[] = [];
  let slow = false;
  const git: GitRun = async (cwd, a, env) => {
    // In a clone without all its objects this would download, past the wait after a slow fetch.
    if (a.includes('cat-file') && a.at(-1)?.endsWith('^{commit}')) assert.equal(env?.GIT_NO_LAZY_FETCH, '1', a.join(' '));
    if (a.includes('fetch')) {
      fetches.push({ args: a });
      if (slow) return { code: -1, stdout: '', stderr: '', timedOut: true };
    }
    const r = await run('git', ['-C', cwd, ...a], { env: { ...process.env, ...env } });
    // cloned()'s remote is a folder; the check wants a network address.
    return a[0] === 'remote' && a[1] === 'get-url' ? { ...r, stdout: 'https://github.com/o/r\n' } : r;
  };
  const over = () => ({ files: [], commits: [], commitCount: 0, made: [] });
  const config = fs.readFileSync(path.join(c.repo, '.git', 'config'), 'utf8');
  assert.deepEqual(await onlyHere(c.dir, git, over()), []);
  assert.equal(fetches.length, 1);
  assert.ok(fetches[0]!.args.includes('--filter=tree:0'));
  assert.equal(fs.readFileSync(path.join(c.repo, '.git', 'config'), 'utf8'), config, 'the clone stays a full one');
  assert.throws(() => execFileSync('git', ['-C', c.repo, 'cat-file', '-e', c.sh(c.bare, 'rev-parse', 'main').trim()], { stdio: 'ignore' }), 'nothing of it is left in the clone');
  // A commit in no trunk: what git reads to compare them goes the same way, and the clone gets none of it (w11250).
  commit(c.repo, 'more.txt');
  const objects = path.join(c.repo, '.git', 'objects');
  const left = () => [...fs.readdirSync(objects).filter((n) => n.startsWith('tmp_ff-fetch-')), ...(fs.existsSync(path.join(objects, 'pack')) ? fs.readdirSync(path.join(objects, 'pack')) : [])];
  const before = left();
  assert.match((await onlyHere(c.dir, git, over())).join(), /1 commit\(s\) its remotes do not have now/);
  assert.throws(() => c.sh(c.repo, 'cat-file', '-e', c.sh(c.bare, 'rev-parse', 'main')), 'nothing of the trunk is in the clone');
  assert.deepEqual(left(), before);
  commit(other, 'big2.bin');
  c.sh(other, 'push', '-q', c.bare, 'HEAD:main');
  // A remote too slow for that is not asked again at once.
  slow = true;
  fetches.length = 0;
  for (let i = 0; i < 3; i++) {
    const o: { unchecked?: true } & ReturnType<typeof over> = over();
    assert.match((await onlyHere(c.dir, git, o)).join(), /commit\(s\) its remotes do not have now/);
    assert.equal(o.unchecked, true);
  }
  assert.equal(fetches.length, 1);
  assert.deepEqual(left(), before);
});

test('w11172: only a downloading git gets the limits, ahead of what its caller sets', () => {
  assert.deepEqual(limitDownload(['-C', 'x', 'rev-parse', 'HEAD']), ['-C', 'x', 'rev-parse', 'HEAD']);
  for (const c of ['fetch', 'clone', 'pull']) {
    const a = limitDownload(['-c', 'pack.threads=1', c, 'origin']);
    assert.deepEqual(a.slice(-4), ['-c', 'pack.threads=1', c, 'origin']);
    assert.ok(a.indexOf('pack.threads=2') > 0 && a.indexOf('pack.threads=2') < a.indexOf('pack.threads=1'));
  }
});
