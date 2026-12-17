import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_RAM_CRITICAL_PCT, FFU_WAITER_ACTIVE_MS, LIGHT_CAP_MULTIPLIER, queueWaitingSessions, totalAgentCap } from '../shared/agentBudget.ts';
import { agentBusyReasons, busyReasons, capacityLines, effectiveAgentCap, hasAgentRoom, hasRoom, loadOf, slotsOf, type Computer } from './placement.ts';
import { MachineManager, agentCap } from './machines.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import type { Config } from './config.ts';
import type { Machine, SessionInfo } from '../shared/types.ts';

const GB = 1024 ** 3;

test('w9530: totalAgentCap doubles multi-slot machines with lightCap and leaves 1-slot / older daemons unchanged', () => {
  assert.equal(LIGHT_CAP_MULTIPLIER, 2);
  assert.equal(totalAgentCap(6, true), 12, 'beast / m5');
  assert.equal(totalAgentCap(10, true), 20, 'lothdesktop');
  assert.equal(totalAgentCap(4, true), 8, 'biscuit');
  assert.equal(totalAgentCap(1, true), 1, 'lothlaptop 1-slot stays 1 (w1832/w2055)');
  assert.equal(totalAgentCap(0, true), 0, 'play-only stays 0');
  assert.equal(totalAgentCap(6, false), 6, 'older daemon without lightCap stays at baseCap');
  assert.equal(totalAgentCap(10, false), 10);
});

test('w9530: queueWaitingSessions excludes active ffu-slot, bench, and Unity slot waiters without excluding holders or stale waiters', () => {
  const now = Date.parse('2026-12-17T06:10:00Z');
  const activeSeen = new Date(now - 30_000).toISOString();
  const staleSeen = new Date(now - FFU_WAITER_ACTIVE_MS - 1_000).toISOString();
  const waiting = queueWaitingSessions(
    {
      ffuSlots: {
        at: new Date(now).toISOString(),
        max: 4,
        slots: [{ id: 'slot1', holder: 'holder1', free: false, stale: false }],
        waiters: [
          { session: 'wait1', since: activeSeen, seen: activeSeen },
          { session: 'stale1', since: staleSeen, seen: staleSeen },
          { session: 'holder1', since: activeSeen, seen: activeSeen },
        ],
      },
      bench: {
        mode: 'exclusive',
        running: [{ ticket: 't1', mode: 'exclusive', what: 'bench', session: 'benchRun' }],
        runningCount: 1,
        waiting: 2,
        waiters: [
          { ticket: 't2', mode: 'shared', what: 'test', session: 'benchWait', ahead: 1 },
          { ticket: 't3', mode: 'shared', what: 'test', session: 'benchRun', ahead: 2 },
        ],
      },
      unity: {
        used: 3,
        limit: 3,
        interactive: 3,
        batch: 0,
        outside: 0,
        players: 0,
        overLimit: false,
        ramLimitPct: 85,
        granted: [],
        at: new Date(now).toISOString(),
        waiting: [{ label: 'slot2', count: 1, holder: 'unityWait', since: activeSeen, why: 'editmode', session: 'unityWait' }],
      },
    },
    now,
  );

  assert.equal(waiting.has('wait1'), true, 'active ffu-slot waiter excluded');
  assert.equal(waiting.has('stale1'), false, 'stale ffu-slot waiter not excluded');
  assert.equal(waiting.has('holder1'), false, 'session holding an ffu slot is not excluded');
  assert.equal(waiting.has('benchWait'), true, 'bench waiter excluded');
  assert.equal(waiting.has('benchRun'), false, 'bench runner not excluded');
  assert.equal(waiting.has('unityWait'), true, 'Unity slot waiter excluded');
});

test('w9530: 2026-12-17 beast scenario (6 light agents, 0 editors, 4 free sandboxes, 56% CPU, 63% RAM) has room and reports real 56% load', () => {
  const beast: Computer = {
    id: 'beast',
    online: true,
    live: 13,
    midTurn: 6,
    maxAgents: 6,
    maxTotalAgents: 12,
    gameMidTurn: 0,
    queueWaiting: 3,
    sandboxes: 5,
    maxSandboxes: 5,
    freeSandboxes: 4,
    memUsedBytes: Math.round(0.63 * 64 * GB),
    memTotalBytes: 64 * GB,
    editors: 0,
    maxEditors: 3,
    cpuPct: 56,
    light: { folders: 10, inUse: 6 },
  };

  assert.equal(effectiveAgentCap(beast), 12);
  assert.equal(hasRoom(beast), true, 'game work (e.g. w9351) can start with 4 free sandboxes and 0 editors');
  assert.deepEqual(busyReasons(beast), []);
  assert.equal(hasAgentRoom(beast), true, 'agent-only work (e.g. w9520) can start in light headroom');
  assert.deepEqual(agentBusyReasons(beast), []);
  assert.equal(loadOf(beast), 56, 'w2054 loadOf reflects real 56% CPU instead of false 100%');
  assert.equal(slotsOf(beast, 'agent'), 6);
  assert.equal(slotsOf(beast, 'game'), 4);

  const lines = capacityLines([beast]);
  const line = lines.find((l) => l.startsWith('- beast')) ?? '';
  assert.match(line, /load 56%/);
  assert.match(line, /13 live agents of 12 \(6 mid-turn, 3 waiting in queue; game cap 6\)/);
  assert.match(line, /agent slot: free \(6 of 12 mid-turn\)/);
});

test('w9530: game cap stays enforced at maxAgents while light headroom stays open, and RAM guards burst above 85% and hard-stops at 95%', () => {
  const base: Computer = {
    id: 'm5',
    online: true,
    live: 10,
    midTurn: 6,
    maxAgents: 6,
    maxTotalAgents: 12,
    gameMidTurn: 6,
    sandboxes: 3,
    maxSandboxes: 3,
    freeSandboxes: 1,
    memUsedBytes: Math.round(0.7 * 48 * GB),
    memTotalBytes: 48 * GB,
    editors: 1,
    maxEditors: 2,
    cpuPct: 40,
  };

  // 6 game agents hit maxAgents=6 for game work, but light agent headroom up to 12 is still open at 70% RAM.
  assert.equal(hasRoom(base), false);
  assert.match(busyReasons(base).join('; '), /6 agents mid-turn of 6/);
  assert.equal(hasAgentRoom(base), true);

  // At 86% RAM and midTurn >= maxAgents (6), light-agent burst headroom pauses.
  const highRam = { ...base, gameMidTurn: 0, memUsedBytes: Math.round(0.86 * 48 * GB) };
  assert.equal(hasAgentRoom(highRam), false);
  assert.match(agentBusyReasons(highRam).join('; '), /RAM 86% used \(light-agent headroom paused above 6 mid-turn\)/);

  // Under maxAgents (5 of 6) at 86% RAM, agent-only work still fits (preserves w1098).
  assert.equal(hasAgentRoom({ ...highRam, midTurn: 5 }), true);

  // At 95% RAM (AGENT_RAM_CRITICAL_PCT), no new agent-only work starts even under maxAgents.
  assert.equal(AGENT_RAM_CRITICAL_PCT, 95);
  const critRam = { ...base, midTurn: 2, gameMidTurn: 0, memUsedBytes: Math.round(0.95 * 48 * GB) };
  assert.equal(hasAgentRoom(critRam), false);
  assert.match(agentBusyReasons(critRam).join('; '), /RAM 95% used/);
});

test('w9530: MachineManager uses totalAgentCapOf for light folders, enforces baseCap for game sandboxes, and excludes active ffu-slot waiters', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w9530-mm-'));
  try {
    const store = new Store(dir);
    const cfg = { dataDir: dir, defaultBase: 'main' } as Config;
    const sessions = new SessionManager(cfg, store);
    const mm = new MachineManager(cfg, store, sessions);

    const m: Machine = {
      id: 'beast',
      host: 'beast',
      purpose: 'test',
      status: 'ready',
      online: true,
      repoPath: 'F:/repo',
      home: 'F:/ffw',
      portalUrl: 'http://127.0.0.1:1',
      sandboxRoot: 'F:/ffw/sandboxes',
      maxSandboxes: 5,
      maxAgentsPerSandbox: 2,
      maxUnity: 3,
      maxSandboxAgents: 6,
      sandboxes: [
        { id: 'slot1', path: 'F:/ffw/sandboxes/slot1', branch: 'main', base: 'main', purpose: '', status: 'ready', sessionIds: [], unity: { state: 'stopped' }, createdAt: '' },
        { id: 'agent1', kind: 'light', path: 'F:/ffw/sandboxes/agent-work/agent1', branch: '', base: '', purpose: '', status: 'ready', sessionIds: [], unity: { state: 'stopped' }, createdAt: '' },
      ],
      sessionIds: [],
      createdAt: new Date().toISOString(),
    };
    store.putMachine(m);

    // Simulate online daemon with lightFolders + lightCap.
    (mm as unknown as { links: Map<string, unknown> }).links.set('beast', {});
    (mm as unknown as { hellos: Map<string, unknown> }).hellos.set('beast', { protocol: 5, lightFolders: true, lightCap: true });

    assert.equal(agentCap(m), 6);
    assert.equal(mm.offersLightCap('beast'), true);
    assert.equal(mm.totalAgentCapOf(m), 12);

    const addSession = (id: string, sb: string, status: SessionInfo['status'] = 'running') => {
      const info: SessionInfo = {
        id,
        title: id,
        kind: 'worker',
        machineId: 'beast',
        machineSandbox: sb,
        status,
        permissionMode: 'bypassPermissions',
        turns: 1,
        costUsd: 0,
        pendingPermissions: [],
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
      };
      sessions.sessions.set(id, { info, live: true } as never);
      return sessions.sessions.get(id)!;
    };

    // 6 light agents mid-turn: under totalCap (12), and 0 game agents (< baseCap 6).
    for (let i = 1; i <= 6; i++) addSession(`light-${i}`, `agent${i}`);
    assert.equal(mm.midTurnTotal('beast'), 6);
    assert.equal(mm.gameMidTurnTotal('beast'), 0);
    assert.equal(mm.capFull(m, { light: true }), undefined, 'light agent allowed past 6 up to 12');
    assert.equal(mm.capFull(m, { light: false }), undefined, 'game agent allowed when 0 game agents are mid-turn');

    // Mark 3 of the light agents as active ffu-slot waiters: active mid-turn drops from 6 to 3!
    const nowIso = new Date().toISOString();
    (mm as unknown as { stats: Map<string, unknown> }).stats.set('beast', {
      ffuSlots: {
        at: nowIso,
        max: 4,
        slots: [],
        waiters: [
          { session: 'light-1', since: nowIso, seen: nowIso },
          { session: 'light-2', since: nowIso, seen: nowIso },
          { session: 'light-3', since: nowIso, seen: nowIso },
        ],
      },
    });
    assert.equal(mm.midTurnTotal('beast'), 3, '3 active ffu-slot waiters excluded from midTurnTotal');

    // Fill 6 game sandbox sessions: game cap (6) is hit, but total active is 3 + 6 = 9 < 12 so light still fits!
    for (let i = 1; i <= 6; i++) addSession(`game-${i}`, `slot${i}`);
    assert.equal(mm.gameMidTurnTotal('beast'), 6);
    assert.equal(mm.midTurnTotal('beast'), 9);
    assert.match(mm.capFull(m, { light: false }) ?? '', /6 agents mid-turn.*agent cap 6/);
    assert.equal(mm.capFull(m, { light: true }), undefined, 'light still has 3 slots left (9 of 12)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
