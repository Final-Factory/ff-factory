import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LOTHDESKTOP_CI_FIRST, WinCiFirst, type Lowered, type ProcFact, type WinCiFirstDeps, type WinProc } from './ciFirstWin.ts';
import { BenchQuiet } from './benchQuiet.ts';
import { formatThrottleLogLine, formatThrottleNote, sanitizeThrottleEvent, throttleProcs, type ProcessThrottleEvent } from '../shared/processThrottle.ts';
import { appendThrottleLog } from '../server/throttleLog.ts';
import { readPortalLogs, type PortalLogsDeps } from '../server/portalLogs.ts';
import { capNotesHook, pushCapNote } from '../server/workerCapNotes.ts';

const P = os.constants.priority;

test('w9269: LOTHDESKTOP_CI_FIRST lowers to BelowNormal, not Idle', () => {
  assert.equal(LOTHDESKTOP_CI_FIRST.priority, P.PRIORITY_BELOW_NORMAL);
  assert.notEqual(LOTHDESKTOP_CI_FIRST.priority, P.PRIORITY_LOW);
});

test('w9269: WinCiFirst lowers to BelowNormal, emits lowered/raised events, and raises legacy Idle entries', async () => {
  const events: ProcessThrottleEvent[] = [];
  const prio = new Map<number, number>([
    [100, P.PRIORITY_NORMAL], // host
    [101, P.PRIORITY_NORMAL], // claude (direct child of host, not lowered)
    [102, P.PRIORITY_NORMAL], // ffu.exe (tool, lowered)
    [200, P.PRIORITY_NORMAL], // CI runner worker
  ]);
  let jobRunning = true;
  let rec: Lowered = {};
  let t = 1_765_764_139_000; // 2025-12-15T02:02:19.000Z
  const procs = (): WinProc[] => [
    { pid: 100, ppid: 1, name: 'node.exe', cmd: 'node agentHost.ts' },
    { pid: 101, ppid: 100, name: 'claude.exe', cmd: 'claude' },
    { pid: 102, ppid: 101, name: 'ffu.exe', cmd: 'ffu.exe --still' },
    ...(jobRunning ? [{ pid: 200, ppid: 1, name: 'Runner.Worker.exe', cmd: 'Runner.Worker.exe' }] : []),
  ];
  const facts = (pids: number[]): ProcFact[] => pids.map((pid) => ({ pid, startedAt: 1_765_764_000_000 + pid, cpuMs: 100 }));
  const deps: WinCiFirstDeps = {
    settings: LOTHDESKTOP_CI_FIRST,
    procs: async () => procs(),
    census: (ps) => ({
      listeners: [],
      workers: ps.filter((p) => p.pid === 200).map((p) => ({ pid: p.pid, root: 'V:/ffw/ffu-runners/ffu-lothdesktop-1' })),
      leftovers: [],
    }),
    hosts: () => [{ session: 'sess-alpha', pid: 100, startedAt: 1_765_764_000_100 }],
    priorityOf: (pid) => prio.get(pid),
    facts: async (pids) => facts(pids),
    machineBusyMs: () => 10_000,
    self: 999,
    mode: 'enforce',
    setPriority: (pid, p) => {
      prio.set(pid, p);
      return true;
    },
    record: {
      read: () => ({ ...rec }),
      write: (l) => {
        rec = { ...l };
      },
    },
    now: () => t,
    log: () => {},
    onEvent: (e) => events.push(e),
  };

  const cf = new WinCiFirst(deps);
  const r1 = await cf.tick();
  assert.equal(r1?.lowered, 1);
  assert.equal(prio.get(102), P.PRIORITY_BELOW_NORMAL);
  assert.equal(events.length, 1);
  assert.equal(events[0].source, 'ci_first');
  assert.equal(events[0].action, 'lowered');
  assert.equal(events[0].session, 'sess-alpha');
  assert.equal(events[0].priority, 'BelowNormal');
  assert.deepEqual(events[0].procs, [{ pid: 102, image: 'ffu.exe' }]);
  assert.match(formatThrottleNote(events[0]), /ci first lowered 1 of your process\(es\) to BelowNormal.*102 ffu\.exe/);

  // Simulate a legacy Idle process (lowered by an older daemon before BelowNormal): raise() still restores it.
  prio.set(102, P.PRIORITY_LOW);
  jobRunning = false;
  t += 60_000;
  const r2 = await cf.tick();
  assert.equal(r2?.raised, 1);
  assert.equal(prio.get(102), P.PRIORITY_NORMAL);
  assert.equal(events.length, 2);
  assert.equal(events[1].source, 'ci_first');
  assert.equal(events[1].action, 'raised');
  assert.equal(events[1].session, 'sess-alpha');
  assert.deepEqual(events[1].procs, [{ pid: 102, image: 'ffu.exe' }]);
  assert.match(formatThrottleNote(events[1]), /ci first raised 1 of your process\(es\) back to their previous priority.*102 ffu\.exe/);
});

test('w9269: BenchQuiet emits suspended and resumed events per session', async () => {
  const events: ProcessThrottleEvent[] = [];
  let holder: { ticket: string; session: string } | undefined = { ticket: 't00002321', session: 'holder-sess' };
  let t = 1_765_781_912_000;
  const procs = [{ pid: 26216, ppid: 1, name: 'ffu.exe', cmd: 'ffu.exe --new-game 7' }];
  const q = new BenchQuiet({
    mode: 'enforce',
    holder: () => holder,
    procs: async () => procs,
    envOf: async () => new Map([[26216, { session: 'ce167f8e' }]]),
    signal: async (list) => list.map((p) => ({ pid: p.pid, status: 'done' as const, id: `id-${p.pid}` })),
    log: () => {},
    now: () => t,
    onEvent: (e) => events.push(e),
  });

  await q.tick();
  assert.equal(events.length, 1);
  assert.equal(events[0].source, 'bench_quiet');
  assert.equal(events[0].action, 'suspended');
  assert.equal(events[0].session, 'ce167f8e');
  assert.equal(events[0].ticket, 't00002321');
  assert.deepEqual(events[0].procs, [{ pid: 26216, image: 'ffu' }]);
  assert.match(formatThrottleNote(events[0]), /bench quiet \(t00002321\) suspended 1 of your process\(es\).*26216 ffu.*not a hang/);

  holder = undefined;
  t += 120_000;
  await q.tick();
  assert.equal(events.length, 2);
  assert.equal(events[1].source, 'bench_quiet');
  assert.equal(events[1].action, 'resumed');
  assert.equal(events[1].session, 'ce167f8e');
  assert.equal(events[1].ticket, 't00002321');
  assert.equal(events[1].why, 'the turn ended');
  assert.match(formatThrottleNote(events[1]), /bench quiet \(t00002321\) resumed 1 of your process\(es\) after up to .* \(the turn ended\)/);
});

test('w9269: portal_logs process_throttle reads, filters and formats events; capNotesHook delivers inline note', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-throttle-test-'));
  try {
    const e1: ProcessThrottleEvent = {
      at: '2026-12-15T02:02:19.000Z',
      source: 'ci_first',
      action: 'lowered',
      session: '3a45f45f',
      procs: [{ pid: 26204, image: 'ffu.exe' }],
      priority: 'BelowNormal',
      why: 'CI job(s) running',
    };
    const e2: ProcessThrottleEvent = {
      at: '2026-12-15T06:58:32.000Z',
      source: 'bench_quiet',
      action: 'suspended',
      session: 'ce167f8e',
      procs: [{ pid: 26216, image: 'ffu' }],
      ticket: 't00002321',
      why: 'timed run, up to 15 min',
    };
    assert.equal(appendThrottleLog(path.join(dir, 'throttle', 'lothdesktop'), e1), true);
    assert.equal(appendThrottleLog(path.join(dir, 'throttle', 'lothdesktop'), e2), true);
    assert.equal(sanitizeThrottleEvent({ at: 'not-a-date', source: 'ci_first', action: 'lowered', session: 'x', procs: [] }), undefined);

    const deps: PortalLogsDeps = {
      dataDir: dir,
      journal: async () => ({ lines: [] }),
      machine: (id) => (id === 'lothdesktop' ? { id, local: false } : undefined),
      machineIds: () => ['lothdesktop'],
      now: () => Date.parse('2026-12-15T08:00:00.000Z'),
    };
    const all = await readPortalLogs(deps, { source: 'process_throttle', machine: 'lothdesktop' });
    assert.match(all, /session=ce167f8e bench_quiet suspended/);
    assert.match(all, /session=3a45f45f ci_first lowered 1 proc\(s\) to=BelowNormal/);
    // Newest first: e2 before e1
    assert.ok(all.indexOf('ce167f8e') < all.indexOf('3a45f45f'));

    const filtered = await readPortalLogs(deps, { source: 'process_throttle', grep: '3a45f45f' });
    assert.match(filtered, /3a45f45f/);
    assert.doesNotMatch(filtered, /ce167f8e/);
    assert.match(formatThrottleLogLine('lothdesktop', e1), /\[2026-12-15T02:02:19\.000Z\] lothdesktop session=3a45f45f/);

    // Inline note delivery via workerCapNotes
    const note = formatThrottleNote(e2);
    pushCapNote(note);
    const hook = capNotesHook();
    const res = await hook({ hook_event_name: 'PostToolUse' } as never, 't1', { signal: new AbortController().signal });
    assert.equal((res as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext, note);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w10355: a cut list names game servers first and says how many there were; a resume says how long it lasted', () => {
  const all = [
    ...Array.from({ length: 30 }, (_, i) => ({ pid: 100 + i, image: 'rustc.exe' })),
    { pid: 7, image: 'ffu-bots.exe' },
    { pid: 8, image: 'ffu-server.exe' },
  ];
  const cut = throttleProcs(all);
  assert.equal(cut.procs.length, 12);
  assert.deepEqual(cut.procs.slice(0, 2).map((p) => p.pid), [8, 7]);
  assert.equal(cut.total, 32);
  assert.equal(throttleProcs(all.slice(0, 3)).total, undefined);
  const e = sanitizeThrottleEvent({ at: '2026-12-23T08:36:06.000Z', source: 'bench_quiet', action: 'resumed', session: 's', ...cut, ms: 279_000, ticket: 't1', why: 'the turn ended' })!;
  const note = formatThrottleNote(e);
  assert.match(note, /resumed 32 of your process\(es\) after up to 4 min 39 s \(the turn ended\): 8 ffu-server\.exe, 7 ffu-bots\.exe, .*\(\+24 more\)\. They did not run in that time/);
  assert.match(formatThrottleLogLine('m', e), /resumed 32 proc\(s\) ticket=t1 after=279s \(the turn ended\).*\(\+20 more\)/);
  const up = formatThrottleNote({ at: e.at, source: 'ci_first', action: 'raised', session: 's', procs: [{ pid: 8, image: 'ffu-server.exe' }], priority: 'Normal' });
  assert.match(up, /raised 1 of your process\(es\) to Normal: 8 ffu-server\.exe\./);
  assert.equal(sanitizeThrottleEvent({ ...e, total: 'x', ms: -1 })!.ms, undefined);
});
