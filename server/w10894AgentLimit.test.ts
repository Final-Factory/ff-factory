// w10894: a computer has one agent limit and every agent mid-turn on it takes one slot, in a game sandbox, in a light agent
// folder or standing. lothsahn: "Let's get rid of the distinction between light and non-light agents ... Let's just set the
// agent limit on machines and each agent, light or otherwise, takes one agent slot".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentBusyReasons, busyReasons, classOf, hasAgentRoom, hasRoom, type Computer } from './placement.ts';
import { AGENT_CAP_REFUSAL, MachineManager, adoptLayout, agentCap, migrateAgentLimit, poolSettingsOf, sandboxSeatsRefusal } from './machines.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import { agentLimitRefusal } from '../machine/sandboxes.ts';
import { legacyAgentTotal, limitOfWelcome } from '../shared/agentBudget.ts';
import { parseMachineConfig, sanitizeMachineConfigReport } from '../shared/machineConfig.ts';
import { LOTH, twoComputers } from './orchestratorsTestKit.ts';
import { startTestMachine } from './testMachine.ts';
import type { Config } from './config.ts';
import type { Machine, SessionInfo } from '../shared/types.ts';

type Place = 'slot1' | 'agent1' | 'agent2' | 'agent3' | undefined;

const box = (id: string, light: boolean) => ({ id, ...(light ? { kind: 'light' as const } : {}), path: `F:/ffw/sandboxes/${id}`, branch: '', base: '', purpose: '', status: 'ready' as const, sessionIds: [], unity: { state: 'stopped' as const }, createdAt: '' });
const record = (over: Partial<Machine>): Machine => ({
  id: 'pc',
  host: 'pc',
  purpose: 'test',
  status: 'ready',
  online: true,
  repoPath: 'F:/repo',
  home: 'F:/ffw',
  root: 'F:/ffw',
  portalUrl: 'http://127.0.0.1:1',
  sandboxRoot: 'F:/ffw/sandboxes',
  maxSandboxes: 1,
  maxAgentsPerSandbox: 2,
  maxUnity: 1,
  sandboxes: [box('slot1', false), box('agent1', true), box('agent2', true), box('agent3', true)],
  sessionIds: [],
  createdAt: new Date().toISOString(),
  ...over,
});

/** A portal started over `machines` as its store holds them, each with an online daemon. */
function portal(dir: string, machines: Machine[], over: Partial<Config> = {}) {
  const store = new Store(dir);
  for (const m of machines) store.putMachine(m);
  const cfg = { dataDir: dir, defaultBase: 'main', ...over } as Config;
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  mm.report = () => {};
  const inner = mm as unknown as { links: Map<string, unknown>; hellos: Map<string, unknown> };
  for (const m of machines) {
    // A slow run of this file lasts into the heartbeat (30 s), which pings each link.
    inner.links.set(m.id, { ws: { send: () => {}, ping: () => {}, close: () => {}, terminate: () => {} } });
    inner.hellos.set(m.id, { protocol: 6, lightFolders: true });
  }
  const add = (id: string, place: Place, o: Partial<SessionInfo> = {}, live = true) => {
    const now = new Date().toISOString();
    const info: SessionInfo = { id, title: id, kind: place ? 'worker' : 'standing', machineId: machines[0].id, ...(place ? { machineSandbox: place } : {}), status: 'running', permissionMode: 'bypassPermissions', turns: 1, costUsd: 0, pendingPermissions: [], createdAt: now, lastActivityAt: now, ...o };
    const s = { info, live } as never;
    sessions.sessions.set(id, s);
    return s;
  };
  return { store, mm, add, get: (id: string) => store.machines.get(id)! };
}

function inTemp(run: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10894-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const computer = (mm: MachineManager, m: Machine): Computer => {
  const mid = mm.midTurnTotal(m.id);
  return { id: m.id, online: true, live: mid, midTurn: mid, maxAgents: agentCap(m), sandboxes: 1, maxSandboxes: 1, freeSandboxes: 1, cpuPct: 10, light: { folders: 3, inUse: 0 } };
};

test('w10894: with a limit of 2 a third agent waits, whatever folder the two and the third run in, new or resumed', () => {
  const pairs: Place[][] = [['agent1', 'agent2'], ['agent1', undefined], ['slot1', 'agent1'], ['slot1', undefined]];
  for (const pair of pairs) {
    inTemp((dir) => {
      const { mm, add, get } = portal(dir, [record({ agentLimit: 2 })]);
      add('one', pair[0]);
      assert.equal(mm.capFull(get('pc')), undefined, 'a second agent fits');
      add('two', pair[1]);
      assert.match(mm.capFull(get('pc')) ?? '', /^2 agents mid-turn .*\(its agent cap 2\)$/, String(pair));
      for (const place of ['agent3', undefined] as const) assert.match(mm.placeFull(add('resumed', place, { status: 'idle' }, false)) ?? '', /its agent cap 2/, `a resume in ${place ?? 'no sandbox'}`);
      const c = computer(mm, get('pc'));
      assert.equal(hasAgentRoom(c), false);
      assert.equal(hasRoom(c), false);
      assert.match(agentBusyReasons(c).join(), /2 agents mid-turn of 2/);
      assert.match(busyReasons(c).join(), /2 agents mid-turn of 2/);
    });
  }
});

test('w10894: game work may use the whole limit, and a computer over its limit takes nothing until it is under it', () => {
  inTemp((dir) => {
    const { mm, add, get, store } = portal(dir, [record({ agentLimit: 4 })]);
    for (const id of ['a', 'b', 'c']) add(id, 'slot1');
    assert.equal(mm.capFull(get('pc')), undefined, '3 game agents of 4: no lower cap of their own');
    for (const id of ['d', 'e', 'f']) add(id, 'agent1');
    assert.match(mm.capFull(get('pc')) ?? '', /^6 agents mid-turn/);
    const sessions = (mm as unknown as { sessions: SessionManager }).sessions.sessions;
    for (const id of ['a', 'b']) sessions.delete(id);
    assert.match(mm.capFull(get('pc')) ?? '', /^4 agents mid-turn/, 'at the limit: still nothing');
    sessions.delete('c');
    assert.equal(mm.capFull(get('pc')), undefined);
    assert.equal(store.machines.get('pc')!.agentLimit, 4);
  });
});

// What the fleet's records held on 2026-12-24 (before that day's stand-in changes, and with them), the total each ran by, and
// the number lothsahn gave it, entered with machine_settings.
const FLEET: Record<string, { old: [Partial<Machine>, number]; lowered: [Partial<Machine>, number]; limit: number }> = {
  beast: { old: [{ maxSandboxes: 5, maxAgentsPerSandbox: 6, maxSandboxAgents: 6 }, 6], lowered: [{ maxSandboxes: 5, maxAgentsPerSandbox: 6, maxSandboxAgents: 6 }, 6], limit: 12 },
  biscuit: { old: [{ maxSandboxes: 2, maxAgentsPerSandbox: 2, maxSandboxAgents: 4 }, 4], lowered: [{ maxSandboxes: 2, maxAgentsPerSandbox: 3, maxSandboxAgents: 3 }, 3], limit: 5 },
  lothdesktop: { old: [{ maxSandboxes: 5, maxAgentsPerSandbox: 2, maxSandboxAgents: 10 }, 10], lowered: [{ maxSandboxes: 5, maxAgentsPerSandbox: 2, maxSandboxAgents: 10 }, 10], limit: 20 },
  m3: { old: [{ maxSandboxes: 1, maxAgentsPerSandbox: 3 }, 3], lowered: [{ maxSandboxes: 1, maxAgentsPerSandbox: 2 }, 2], limit: 3 },
  m5: { old: [{ maxSandboxes: 3, maxAgentsPerSandbox: 2 }, 6], lowered: [{ maxSandboxes: 3, maxAgentsPerSandbox: 1 }, 3], limit: 6 },
  lothlaptop: { old: [{ maxSandboxes: 1, maxAgentsPerSandbox: 1 }, 1], lowered: [{ maxSandboxes: 1, maxAgentsPerSandbox: 2 }, 2], limit: 2 },
};

test('w10894: the first start gives each computer the cap its game work had, once; a limit set afterwards holds over a restart', () => {
  for (const which of ['old', 'lowered'] as const) {
    inTemp((dir) => {
      const first = portal(dir, Object.entries(FLEET).map(([id, f]) => record({ id, ...f[which][0] })));
      for (const [id, f] of Object.entries(FLEET)) {
        const m = first.get(id);
        assert.equal(agentCap(m), f[which][1], `${id} from its ${which} settings`);
        assert.equal(m.maxSandboxAgents, f[which][0].maxSandboxAgents, `${id} keeps the old key for a rolled-back portal`);
        first.mm.setAgentLimit(id, f.limit, 'its number', 'test', '2026-12-24T08:00:00.000Z');
        assert.equal(poolSettingsOf(m)!.maxAgents, f.limit);
      }
      const again = portal(dir, [...first.store.machines.values()]);
      for (const [id, f] of Object.entries(FLEET)) assert.equal(agentCap(again.get(id)), f.limit, `${id} after a restart`);
    });
  }
});

test('w10894: any whole number from 1 is a limit whatever the sandbox count, default is every sandbox full, and the daemon hears it at once', () => {
  inTemp((dir) => {
    const { mm, get } = portal(dir, [record({ maxSandboxes: 3 })]);
    const sent: { type: string; agentLimit?: number }[] = [];
    (mm as unknown as { links: Map<string, unknown> }).links.set('pc', { ws: { ping: () => {}, close: () => {}, terminate: () => {}, send: (s: string) => sent.push(JSON.parse(s)) } });
    const set = (n: number | 'default') => agentCap(mm.setAgentLimit('pc', n, 'w', 'b', '2026-12-24T08:00:00.000Z'));
    for (const n of [1, 3, 7, 64]) assert.equal(set(n), n);
    assert.equal(set('default'), 6);
    assert.deepEqual(sent.filter((x) => x.type === 'welcome').map((x) => x.agentLimit), [1, 3, 7, 64, 6]);
    for (const n of [0, 2.5, -1, 65]) assert.throws(() => set(n), /whole number from 1 to 64/);
    assert.equal(agentCap(get('pc')), 6, 'a refused value changes nothing');
  });
});

test('w10894: machine_settings sets the agent limit and reads back the value set and the one placement uses', async (t) => {
  const env = await twoComputers(t);
  const disp = env.dispatcher().info;
  const set = await env.call(env.chat(LOTH).info, 'machine_settings', { machine: 'pc', setting: 'agentLimit', value: '3', why: 'lothsahn: "3 agent slots"' });
  assert.equal(set.isError, false, set.text);
  assert.match(set.text, /^pc: \d+ -> 3 agents, \d+ running\./);
  assert.match(set.text, /set 3, placement uses 3, \d+ running.*\(set by .*orchestrator at .*3 agent slots/);
  assert.equal(agentCap(env.store.machines.get('pc')!), 3);
  assert.match((await env.call(disp, 'machine_settings', { machine: 'pc' })).text, /agent limit .*set 3, placement uses 3/);
  assert.match((await env.call(disp, 'list_machines', {})).text, /agent limit .*set 3, placement uses 3/);
  for (const value of ['on', '0', '2.5']) assert.equal((await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'agentLimit', value, why: 'test' })).isError, true, value);
  assert.equal((await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'agentLimit', value: 4 })).isError, true, 'no why');
  assert.equal((await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value: 3, why: 'test' })).isError, true);
  const add = await env.call(disp, 'add_machine', { id: 'pc', max_sandbox_agents: 4 });
  assert.equal(add.isError, true);
  assert.match(add.text, /agent_limit/);
  assert.equal(agentCap(env.store.machines.get('pc')!), 3);
  // A play-only computer: the value set is not the one in effect, and the line says so.
  env.store.machines.get('pc')!.playOnly = 'timing';
  assert.match((await env.call(disp, 'machine_settings', { machine: 'pc' })).text, /set 3, placement uses 0.*NOT IN EFFECT/);
  assert.match((await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'agentLimit', value: 5, why: 'test' })).text, /^pc: agent limit set to 5, but it has NO EFFECT: placement uses 0/);
});

test('w10894: a settings answer is what placement does: the change, no change, or a refusal naming the setting that decides', async (t) => {
  const env = await twoComputers(t);
  const disp = env.dispatcher().info;
  const call = (tool: string, a: Record<string, unknown>) => env.call(disp, tool, { why: 'test', ...a });
  const pc = () => env.store.machines.get('pc')!;
  const placed = () => env.agents.places().find((p) => p.id === 'pc')!.maxAgents;
  await call('machine_settings', { machine: 'pc', setting: 'agentLimit', value: 4 });
  assert.equal(placed(), 4);
  const down = await call('machine_settings', { machine: 'pc', setting: 'agentLimit', value: 2 });
  assert.match(down.text, /^pc: 4 -> 2 agents, 0 running\./);
  assert.equal(placed(), 2);
  assert.match((await call('machine_settings', { machine: 'pc', setting: 'agentLimit', value: 2 })).text, /^pc: agent limit 2 already, nothing changed, 0 running/);
  // The three numbers in one read: running agents, folders on disk, ffu build slots.
  const all = (await env.call(disp, 'machine_settings', { machine: 'pc' })).text;
  assert.match(all, /^agent limit .*set 2, placement uses 2/m);
  assert.match(all, /^folder limit/m);
  assert.match(all, /ffuBuildSlots/);
  // Agents per game sandbox does not raise the computer's limit, and says which setting does (LothLaptop, 2026-12-24).
  const seats = pc().maxAgentsPerSandbox;
  const up = await env.call(disp, 'add_machine', { id: 'pc', max_agents_per_sandbox: 6 });
  assert.equal(up.isError, true);
  assert.match(up.text, /would change nothing on pc: at most 2 agents run on it at once.*machine_settings agentLimit/);
  assert.equal(pc().maxAgentsPerSandbox, seats);
  assert.equal(placed(), 2);
  const seat = (over: Partial<Machine>, change: Parameters<typeof sandboxSeatsRefusal>[1]) => sandboxSeatsRefusal({ ...pc(), agentLimit: 2, maxAgentsPerSandbox: 2, ...over }, change);
  assert.match(seat({ sandboxRoot: undefined }, { maxAgentsPerSandbox: 6 }) ?? '', /it has no game sandboxes.*machine_settings agentLimit/);
  assert.match(seat({}, { maxAgentsPerSandbox: 6 }) ?? '', /at most 2 agents run/);
  assert.equal(seat({ agentLimit: 8 }, { maxAgentsPerSandbox: 3 }), undefined);
  assert.equal(seat({ agentLimit: 3 }, { maxAgentsPerSandbox: 4 }), undefined, 'a third may share');
  assert.equal(seat({ agentLimit: 5, maxAgentsPerSandbox: 3 }, { maxAgentsPerSandbox: 2 }), undefined, 'lowering, as on biscuit');
  // Judged on what the same call leaves.
  assert.equal(seat({}, { maxAgentsPerSandbox: 4, agentLimit: 8 }), undefined);
  assert.equal(seat({ playOnly: 'timing', agentLimit: 4 }, { maxAgentsPerSandbox: 3, playOnly: '' }), undefined);
  assert.equal(seat({ sandboxRoot: undefined, agentLimit: undefined }, { maxAgentsPerSandbox: 8, sandboxRoot: 'F:/sb' }), undefined);
  // An offline computer's folders are still there: "none" is only for one that makes none.
  const mm = (env.agents as unknown as { machines: MachineManager }).machines;
  const real = { on: mm.isOnline, light: mm.offersLight };
  mm.offersLight = () => false;
  mm.isOnline = () => true;
  assert.match(env.agents.folderLimitLine('pc'), /^folder limit: none/);
  mm.isOnline = () => false;
  assert.doesNotMatch(env.agents.folderLimitLine('pc'), /^folder limit: none/);
  mm.isOnline = real.on;
  mm.offersLight = real.light;
  // The status lines say N of M agents, with the limit placement uses.
  for (const tool of ['list_sandboxes', 'list_machines']) assert.doesNotMatch((await env.call(disp, tool, {})).text, /agents each|live agents of/);
  assert.match((await env.call(disp, 'list_sandboxes', {})).text, /pc .*0 of 2 agents/);
  // N is every agent its starts are held by, a standing one included.
  const total = mm.midTurnTotal;
  mm.midTurnTotal = (id) => (id === 'pc' ? 2 : 0);
  assert.match((await env.call(disp, 'list_sandboxes', {})).text, /pc .*2 of 2 agents/);
  assert.match(env.agents.agentLimitLine('pc'), /placement uses 2, 2 running/);
  assert.equal(env.agents.places().find((p) => p.id === 'pc')!.running, 2);
  mm.midTurnTotal = total;
});

test('w10894: a computer starts at the cap its game work had, and a cell takes its hub\'s cap as it stands', () => {
  inTemp((dir) => {
    const { get } = portal(dir, [record({ id: 'own', maxSandboxes: 3, maxSandboxAgents: 5 }), record({ id: 'derived', maxSandboxes: 3 }), record({ id: 'one', maxAgentsPerSandbox: 1 }), record({ id: 'nopool', sandboxRoot: undefined })]);
    assert.deepEqual(['own', 'derived', 'one', 'nopool'].map((id) => agentCap(get(id))), [5, 6, 1, 2]);
    assert.equal(get('nopool').agentLimit, undefined);
  });
  inTemp((dir) => {
    const { get } = portal(dir, [record({ id: 'beast', maxSandboxAgents: 3 })], { cellMode: { project: 'x' } } as never);
    assert.equal(agentCap(get('beast')), 3);
  });
});

test('w10894: a changed limit is the one placement uses, for a computer that had its own total and for one that had not', () => {
  for (const before of [{ maxSandboxAgents: 6 }, {}]) {
    inTemp((dir) => {
      const { mm, add, get } = portal(dir, [record({ maxSandboxes: 3, ...before })]);
      for (const id of ['a', 'b', 'c']) add(id, 'agent1');
      assert.equal(mm.capFull(get('pc')), undefined);
      mm.deployMachine({ id: 'pc', agentLimit: 3 });
      assert.match(mm.capFull(get('pc')) ?? '', /its agent cap 3/);
      assert.equal(hasAgentRoom(computer(mm, get('pc'))), false);
      // The sandbox counts no longer decide it.
      mm.deployMachine({ id: 'pc', maxAgentsPerSandbox: 1 });
      assert.equal(agentCap(get('pc')), 3);
    });
  }
});

test('w10894: a new computer gets its own limit with its pool', () => {
  const m = record({ sandboxRoot: undefined, maxSandboxes: undefined, maxAgentsPerSandbox: undefined });
  const pool = { root: 'F:/x/sandboxes', maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2, diskWarnGB: 30, diskCriticalGB: 15 };
  adoptLayout(m, { root: 'F:/x', appDir: 'F:/x/daemon', repoPath: 'F:/x/repo', sandboxes: pool });
  assert.equal(m.agentLimit, 6);
  adoptLayout(m, { root: 'F:/x', appDir: 'F:/x/daemon', repoPath: 'F:/x/repo', sandboxes: { ...pool, maxSandboxes: 5 } });
  assert.deepEqual([m.maxSandboxes, m.agentLimit], [5, 6]);
});

test('w10894: a restart never changes a computer set up on this version, nor one whose play-only is cleared', () => {
  inTemp((dir) => {
    const { mm, get } = portal(dir, [record({ agentLimit: 3 })]);
    const base = get('pc');
    const { machine } = mm.register({ ...base, id: 'fresh', agentLimit: undefined, maxSandboxAgents: undefined, maxSandboxes: 3, maxAgentsPerSandbox: 2 });
    assert.equal(agentCap(machine), 6);
    assert.equal(migrateAgentLimit(machine, false), undefined);
    assert.equal(agentCap(machine), 6);
  });
  const play = record({ playOnly: 'a person plays here', agentLimit: undefined, maxSandboxAgents: undefined, maxSandboxes: 1, maxAgentsPerSandbox: 2 });
  migrateAgentLimit(play, false);
  assert.equal(agentCap(play), 0);
  play.playOnly = undefined;
  assert.equal(migrateAgentLimit(play, false), undefined);
  assert.equal(agentCap(play), 2);
  const big = record({ agentLimit: undefined, maxSandboxAgents: undefined, maxSandboxes: 8, maxAgentsPerSandbox: 9 });
  migrateAgentLimit(big, false);
  assert.equal(big.agentLimit, 64);
});

test('w10894: a daemon holds the limit its portal names, and an older portal\'s or daemon\'s mix is never stricter than the portal', () => {
  // New portal, new daemon: the number as it stands. Its refusal is a capacity wait to the portal.
  assert.equal(limitOfWelcome({ agentLimit: 2, maxSessions: 2 }, true), 2);
  const two = ['a', 'b'].map((id) => ({ id, sandbox: 'agent1', status: 'running' as const, live: true }));
  assert.equal(agentLimitRefusal(two.slice(1), 2), undefined);
  assert.match(agentLimitRefusal(two, 2) ?? '', AGENT_CAP_REFUSAL);
  // Old portal, new daemon: the total that portal runs by.
  assert.deepEqual([1, 2, 6].map((n) => limitOfWelcome({ maxSessions: n }, true)), [1, 4, 12]);
  assert.equal(limitOfWelcome({ maxSessions: 2 }, false), 2);
  // New portal, old daemon: it reads maxSessions and pool.maxAgents, both the limit, and doubles them for itself.
  inTemp((dir) => {
    const { mm, get } = portal(dir, [record({ id: 'biscuit', agentLimit: 5 })]);
    const w = (mm as unknown as { welcomeOf(m: Machine): { maxSessions: number; agentLimit: number; sandboxes: { maxAgents: number } } }).welcomeOf(get('biscuit'));
    assert.deepEqual([w.maxSessions, w.agentLimit, w.sandboxes.maxAgents], [5, 5, 5]);
    assert.ok(legacyAgentTotal(w.maxSessions) >= w.agentLimit);
  });
});

test('w10894: a machine.json with the retired key is still read, and the portal takes nothing from it', () => {
  const r = parseMachineConfig(JSON.stringify({ version: 1, id: 'beast', portal: { maxSandboxAgents: 6, maxUnity: 3 } }));
  assert.ok('config' in r, JSON.stringify(r));
  const rep = sanitizeMachineConfigReport({ path: 'x', state: 'ok', daemon: [], unknown: [], portal: r.config.portal });
  assert.deepEqual(rep?.portal, { maxUnity: 3 });
});

test('w10894: the size classes of the numbers lothsahn gave', () => {
  const at = Object.fromEntries(Object.entries(FLEET).map(([id, f]) => [id, classOf({ maxAgents: f.limit })]));
  assert.deepEqual(at, { beast: 'xlarge', biscuit: 'large', lothdesktop: 'xlarge', m3: 'medium', m5: 'large', lothlaptop: 'medium' });
});

test('w10894: one placement pass counts the running agents of every computer in one walk of the sessions, not one per computer', async (t) => {
  const env = await twoComputers(t);
  const all = env.sessions.sessions;
  const values = all.values.bind(all);
  const walksOf = (fn: () => unknown) => {
    let walks = 0;
    all.values = () => (walks++, values());
    try {
      fn();
    } finally {
      all.values = values;
    }
    return walks;
  };
  const two = walksOf(() => env.agents.places());
  for (const id of ['third', 'fourth', 'fifth']) {
    const m = await startTestMachine(env.machines, { id, sandboxes: ['slot1'] });
    env.closers.push(() => m.stop());
  }
  const places = env.agents.places();
  assert.equal(places.length, 5);
  assert.equal(walksOf(() => env.agents.places()), two);
  for (const p of places) assert.equal(p.running, env.machines.runningOn(p.id), p.id);
});
