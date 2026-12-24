import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_RAM_CRITICAL_PCT, FFU_WAITER_ACTIVE_MS, queueWaitingSessions } from '../shared/agentBudget.ts';
import { agentBusyReasons, busyReasons, capacityLines, hasAgentRoom, hasRoom, loadOf, slotsOf, type Computer } from './placement.ts';
import { MachineManager, agentCap } from './machines.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import type { Config } from './config.ts';
import type { Machine, SessionInfo } from '../shared/types.ts';

const GB = 1024 ** 3;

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
    maxAgents: 12,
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
  assert.match(line, /13 live agents of 12 \(6 mid-turn, 3 waiting in queue\)/);
  assert.match(line, /agent slot: free \(6 of 12 mid-turn\)/);
});

test('w9530, w10894: game and light work share one limit, and RAM pauses agent-only work from half of it at 85% and stops it at 95%', () => {
  const base: Computer = {
    id: 'm5',
    online: true,
    live: 10,
    midTurn: 6,
    maxAgents: 12,
    sandboxes: 3,
    maxSandboxes: 3,
    freeSandboxes: 1,
    memUsedBytes: Math.round(0.7 * 48 * GB),
    memTotalBytes: 48 * GB,
    editors: 1,
    maxEditors: 2,
    cpuPct: 40,
  };

  // 6 of 12: room for both kinds at 70% RAM; at 12 of 12 for neither.
  assert.equal(hasRoom(base), true);
  assert.match(busyReasons({ ...base, midTurn: 12 }).join('; '), /12 agents mid-turn of 12/);
  assert.match(agentBusyReasons({ ...base, midTurn: 12 }).join('; '), /12 agents mid-turn of 12/);
  assert.equal(hasAgentRoom(base), true);

  // At 86% RAM and half the limit mid-turn, agent-only work pauses.
  const highRam = { ...base, memUsedBytes: Math.round(0.86 * 48 * GB) };
  assert.equal(hasAgentRoom(highRam), false);
  assert.match(agentBusyReasons(highRam).join('; '), /RAM 86% used with 6 of 12 agents mid-turn/);

  // Under half (5 of 12) at 86% RAM, agent-only work still fits (preserves w1098).
  assert.equal(hasAgentRoom({ ...highRam, midTurn: 5 }), true);

  // At 95% RAM (AGENT_RAM_CRITICAL_PCT), no new agent-only work starts even under maxAgents.
  assert.equal(AGENT_RAM_CRITICAL_PCT, 95);
  const critRam = { ...base, midTurn: 2, memUsedBytes: Math.round(0.95 * 48 * GB) };
  assert.equal(hasAgentRoom(critRam), false);
  assert.match(agentBusyReasons(critRam).join('; '), /RAM 95% used/);
});

test('w9530: MachineManager excludes active ffu-slot waiters from the count its agent limit holds', () => {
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
      agentLimit: 9,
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

    assert.equal(agentCap(m), 9);
    assert.equal(mm.offersLightCap('beast'), true);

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

    for (let i = 1; i <= 6; i++) addSession(`light-${i}`, `agent${i}`);
    assert.equal(mm.midTurnTotal('beast'), 6);
    assert.equal(mm.capFull(m), undefined);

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

    // 6 in game sandboxes beside them: 3 + 6 = 9 of 9, whatever folder the next one runs in.
    for (let i = 1; i <= 6; i++) addSession(`game-${i}`, `slot${i}`);
    assert.equal(mm.midTurnTotal('beast'), 9);
    assert.match(mm.capFull(m) ?? '', /9 agents mid-turn.*agent cap 9/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
