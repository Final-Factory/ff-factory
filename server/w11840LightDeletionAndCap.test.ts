/**
 * w11840: regression tests for:
 * 1. Borrower scan excluding provably non-git cache paths (`isKnownCachePath`) without weakening git-borrow detection.
 * 2. `lightFolderCap` / `lightFolderCap.early` not evicting waiting workers when free/finished folders are held only by
 *    `w11705` grace periods, `staleOutput` dry-run, or deletion/borrow-scan timeouts, or when no number `1..cap` is free.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Borrowers, isKnownCachePath } from './borrowers.ts';
import { PlaceAgain, type PlaceAgainDeps } from './placeAgain.ts';
import type { LightCapMode } from './lightCap.ts';
import type { Machine, MachineSandbox, SessionInfo } from '../shared/types.ts';
import { SWEEP_WAITS } from '../shared/folderState.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const id = { GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: '1+dev@users.noreply.github.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: '1+dev@users.noreply.github.com' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

const MIN = 60_000;
const NOW = Date.parse('2026-12-29T13:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

test('w11840: isKnownCachePath matches provably non-git cache subtrees and rejects git-bearing or arbitrary paths', () => {
  const install = path.resolve('/ffw');
  const skip = [
    'cache/slots/agent46/npm/_cacache',
    'cache/slots/agent2/npm/_npx',
    'cache/slots/agent46/uv/archive-v0',
    'cache/slots/agent11/uv/wheels-v8',
    'cache/slots/agent11/uv/simple-v28',
    'cache/slots/agent11/uv/sdists-v9',
    'cache/slots/agent11/uv/builds-v0',
    'cache/slots/agent11/uv/environments-v2',
    'cache/slots/agent11/uv/interpreter-v4',
    'cache/slots/agent19/upm/db',
    'cache/slots/agent19/upm/npm',
    'cache/slots/agent36/ms-playwright',
    'cache/slots/agent1/pip/http',
    'cache/slots/agent1/pip/http-v2',
    'cache/slots/agent1/pip/wheels',
    'cache/slots/agent1/nuget/packages',
    'cache/slots/agent1/nuget/v3-cache',
    'cache/slots/agent1/cargo/registry/cache',
    'cache/slots/agent1/cargo/registry/src',
    'cache/slots/agent1/asset-store',
    'cache/npm/_cacache',
    'cache/uv/archive-v0',
    'cache/upm/db',
    'cache/ms-playwright',
    'cache/sccache',
    'cache/ffu-shared/sccache',
    'cache/ffu-shared/cargo/registry/cache',
    'cache/ffu-shared/cargo/registry/src',
    'cache-medium/uv/archive-v0',
    'cache-medium/npm/_cacache',
  ];
  for (const rel of skip) {
    assert.ok(isKnownCachePath(path.join(install, rel), install), `should skip ${rel}`);
    assert.ok(!isKnownCachePath(path.join(install, rel), undefined), `needs known install for ${rel}`);
    assert.ok(!isKnownCachePath(path.join(path.resolve('/other'), rel), install), `outside install: ${rel}`);
  }
  const keep = [
    'cache',
    'cache/slots',
    'cache/slots/agent46',
    'cache/slots/agent46/my-clone',
    'cache/slots/agent46/uv/git-v0',
    'cache/slots/agent46/upm/git',
    'cache/slots/agent46/cargo/git',
    'cache/slots/agent46/cargo/registry/index',
    'cache/ffu-shared/cargo/git',
    'cache/ffu-shared/cargo/registry/index',
    'sandboxes/agent-work/agent46/npm/_cacache',
    'tmp/ffa-0a1b2c3d/cache/slots/agent46/npm/_cacache',
  ];
  for (const rel of keep) assert.ok(!isKnownCachePath(path.join(install, rel), install), `must still walk ${rel}`);
});

test('w11840: Borrowers skips non-git slot cache subtrees during lookNow and freshWalk, while still catching clones in cache/slots and cargo/git', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11840b-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const install = path.join(root, 'install');
  const origin = path.join(root, 'origin.git');
  const lender = path.join(install, 'sandboxes', 'agent-work', 'agent32', 'repo');
  fs.mkdirSync(path.dirname(lender), { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, lender);
  git(lender, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(lender, 'push', '-q', 'origin', 'HEAD:main');

  const at = (rel: string) => path.join(install, ...rel.split('/'));
  const cacheDirs = [
    'cache/slots/agent46/npm/_cacache/index-v5/c1',
    'cache/slots/agent46/npm/_npx/b388654678d519d9',
    'cache/slots/agent46/uv/archive-v0/Jg2-5cDEpDWwQHAo',
    'cache/slots/agent11/uv/wheels-v8/pypi/urllib3',
    'cache/slots/agent19/upm/db/index-v5/1d',
    'cache/slots/agent36/ms-playwright/webkit-2359',
    'cache/ffu-shared/sccache/0/a',
  ];
  for (const rel of cacheDirs) fs.mkdirSync(at(rel), { recursive: true });

  const listed: string[] = [];
  const readdir = async (dir: string) => {
    listed.push(dir);
    return fs.promises.readdir(dir, { withFileTypes: true });
  };
  const makeBorrowers = () => new Borrowers({ roots: () => [install], install: () => install, readdir });

  assert.equal(await makeBorrowers().of(lender), undefined);
  for (const rel of cacheDirs) {
    assert.ok(!listed.includes(at(rel)), `must not enter skipped cache path ${rel}`);
  }

  // A shared clone in an arbitrary folder under cache/slots/<slot> is still caught.
  const directClone = at('cache/slots/agent46/my-clone');
  git(root, 'clone', '-q', '--shared', lender, directClone);
  const kept1 = await makeBorrowers().of(lender);
  assert.deepEqual(kept1?.by, [directClone]);
  fs.rmSync(directClone, { recursive: true, force: true });

  // A shared clone under cargo/git (git dependency) is still caught.
  const cargoGitClone = at('cache/slots/agent46/cargo/git/checkouts/dep');
  fs.mkdirSync(path.dirname(cargoGitClone), { recursive: true });
  git(root, 'clone', '-q', '--shared', lender, cargoGitClone);
  const kept2 = await makeBorrowers().of(lender);
  assert.deepEqual(kept2?.by, [cargoGitClone]);
});

function lightSb(id: string, o: Partial<MachineSandbox> = {}): MachineSandbox {
  return {
    id,
    kind: 'light',
    path: `F:\\ffw\\sandboxes\\agent-work\\${id}`,
    branch: '',
    base: '',
    purpose: '',
    status: 'ready',
    unity: { state: 'stopped' },
    sessionIds: [],
    createdAt: iso(NOW - 300 * MIN),
    madeHere: true,
    ...o,
  };
}

function worker(id: string, sb: string, o: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    kind: 'worker',
    title: id,
    status: 'stopped',
    permissionMode: 'default',
    createdAt: iso(NOW - 300 * MIN),
    lastActivityAt: iso(NOW - 90 * MIN),
    turns: 1,
    costUsd: 0,
    pendingPermissions: [],
    machineId: 'beast',
    machineSandbox: sb,
    ...o,
  };
}

function lightKit(sessions: SessionInfo[], sandboxes: MachineSandbox[], o: {
  cap: number;
  early?: LightCapMode;
  live?: Set<string>;
  finished?: Set<string>;
  dropLight?: PlaceAgainDeps['dropLight'];
  retireLight?: PlaceAgainDeps['retireLight'];
  now?: () => number;
}) {
  const m = {
    id: 'beast',
    online: true,
    platform: 'win32',
    sandboxes,
  } as unknown as Machine;
  const stopped: string[] = [];
  const retired: string[] = [];
  const p = new PlaceAgain({
    sessions: () => sessions,
    machine: (id) => (id === 'beast' ? m : undefined),
    machines: () => [m],
    online: (id) => id === 'beast',
    unityHolders: () => [],
    queued: () => true,
    isLive: (id) => o.live?.has(id) ?? false,
    workOver: (s) => (o.finished?.has(s.id) ? 'its request is closed (w1 done)' : undefined),
    stopEditor: async () => {},
    switchBranch: async () => ({ notes: [] }),
    save: () => {},
    saveMachine: () => {},
    note: () => {},
    drain: () => {},
    light: () => true,
    dropLight: o.dropLight ?? (async () => 'deleted'),
    lightCap: () => ({ mode: 'on', cap: o.cap, early: o.early ?? 'on' }),
    retireLight: o.retireLight ?? (async (_m, id) => (retired.push(id), 'Deleted light folder')),
    stopLive: (id) => {
      stopped.push(id);
      o.live?.delete(id);
      const s = sessions.find((x) => x.id === id);
      if (s) s.status = 'stopped';
    },
    keepLive: () => undefined,
    now: o.now ?? (() => NOW),
  });
  return { p, m, stopped, retired };
}

test('w11840: lightFolderCap.early does not evict waiting workers when free folders are held by w11705 grace, dry-run, or borrow-scan timeouts', async () => {
  for (const kind of ['grace', 'dry-run', 'timeout'] as const) {
    const live = new Set(['w2', 'w3']);
    const finished = new Set<string>();
    const sessions: SessionInfo[] = [
      worker('w1', 'agent1'), // stopped waiting worker
      worker('w2', 'agent2', { status: 'idle' }), // idle waiting worker (early candidate)
      worker('w3', 'agent3', { status: 'idle' }), // idle waiting worker (early candidate)
    ];
    const sbs: MachineSandbox[] = [
      lightSb('agent1', { sessionIds: ['w1'] }),
      lightSb('agent2', { sessionIds: ['w2'] }),
      lightSb('agent3', { sessionIds: ['w3'] }),
    ];
    for (let i = 4; i <= 15; i++) {
      const wid = `d${i}`;
      finished.add(wid);
      sessions.push(worker(wid, `agent${i}`));
      sbs.push(lightSb(`agent${i}`, { sessionIds: [wid] }));
    }
    const refusal =
      kind === 'grace'
        ? (sb: string) => `delete refused: light folder ${sb}: its worker counts as closed for less than 30 min; nothing was deleted; ${SWEEP_WAITS}`
        : kind === 'dry-run'
          ? (sb: string) => `delete refused: light folder ${sb}: the clean-up of stale output is on dry-run here (machines.cleanup.staleOutput); nothing was deleted; ${SWEEP_WAITS}`
          : (sb: string) => `delete refused: light folder ${sb}: it cannot be told whether another clone borrows its git objects: the look took over 1 min (F:\\ffw\\cache\\slots\\agent46\\uv\\archive-v0\\x gave no answer); nothing was deleted`;
    let now = NOW;
    const k = lightKit(sessions, sbs, {
      cap: 6,
      early: 'on',
      live,
      finished,
      now: () => now,
      dropLight: async (_m, sb) => {
        throw new Error(refusal(sb));
      },
    });
    // Tick 1: lightSweep tries finished folders (all refused -> dropRefused populated).
    k.p.tick();
    await new Promise((r) => setTimeout(r, 15));
    // Tick 2: lightRetire runs with all 15 folders present (3 waiting + 12 sweep-held) vs cap 6.
    now += MIN;
    k.p.tick();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual([k.stopped, k.retired], [[], []], `${kind}: 3 waiting workers <= cap 6 must not be evicted by 12 sweep-held folders`);
  }
});

test('w11840: waiting worker numbered above cap is not evicted while 1..cap are occupied by grace-held folders, and retires once a lower number frees', async () => {
  const live = new Set(['w5']);
  const finished = new Set(['d1', 'd2', 'd3', 'd4']);
  const sessions: SessionInfo[] = [
    worker('d1', 'agent1'),
    worker('d2', 'agent2'),
    worker('d3', 'agent3'),
    worker('d4', 'agent4'),
    worker('w5', 'agent5', { status: 'idle' }),
  ];
  const sbs: MachineSandbox[] = [
    lightSb('agent1', { sessionIds: ['d1'] }),
    lightSb('agent2', { sessionIds: ['d2'] }),
    lightSb('agent3', { sessionIds: ['d3'] }),
    lightSb('agent4', { sessionIds: ['d4'] }),
    lightSb('agent5', { sessionIds: ['w5'] }),
  ];
  let now = NOW;
  const k = lightKit(sessions, sbs, {
    cap: 4,
    early: 'on',
    live,
    finished,
    now: () => now,
    dropLight: async (_m, sb) => {
      throw new Error(`delete refused: light folder ${sb}: its worker counts as closed for less than 30 min; nothing was deleted; ${SWEEP_WAITS}`);
    },
  });
  k.p.tick();
  await new Promise((r) => setTimeout(r, 15));
  now += MIN;
  k.p.tick();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual([k.stopped, k.retired], [[], []], 'agent1..agent4 all occupied on disk -> no free number 1..4 for agent5');

  // Once agent1 is actually deleted by the sweep, number 1 is free and agent5 may retire.
  sbs.splice(0, 1);
  now += MIN;
  k.p.tick();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(k.stopped, ['w5'], 'number 1 is free -> idle worker in agent5 stopped');
  now += MIN;
  k.p.tick();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(k.retired, ['agent5'], 'agent5 retired once a lower number is free');
});
