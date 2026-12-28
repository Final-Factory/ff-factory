import assert from 'node:assert/strict';
import os from 'node:os';
import { test } from 'node:test';
import type { QuietHolder } from './benchQuiet.ts';
import { inSlotOf, NightlyPlayers } from './nightlyPlayers.ts';
import type { Proc } from './unity.ts';

const { PRIORITY_NORMAL: NORMAL, PRIORITY_ABOVE_NORMAL: ABOVE, PRIORITY_BELOW_NORMAL: BELOW } = os.constants.priority;
const night: QuietHolder = { ticket: 't1', ownerPid: 10, sandboxes: ['slot2'], why: 'nightly e2e play tests', over: 'over' };
const player = (pid: number, ppid: number, peer = 'host'): Proc => ({ pid, ppid, name: 'finalfactory.exe', cmd: `V:\\players\\slot1\\finalfactory.exe -logFile ${peer}.log` });

/** As the daemon's players broker leaves one (seen on LothDesktop, 2026-12-28): its launcher, the parent, is gone. */
const brokered = (pid: number, slot = 'slot2-0'): Proc => ({ pid, ppid: 9000 + pid, name: 'finalfactory.exe', cmd: `V:\\ffw\\players\\${slot}\\player\\finalfactory.exe -ffAgentControl true -ffAutomationRole Host` });

function world(over: { enabled?: boolean; refuse?: boolean } = {}) {
  const w = {
    holder: night as QuietHolder | undefined,
    procs: [{ pid: 10, ppid: 1, name: 'python.exe', cmd: 'python ffnightly.py' }] as Proc[],
    pri: new Map<number, number>(),
    sets: [] as [number, number][],
    paused: [] as string[],
    now: 0,
    lines: [] as string[],
  };
  const n = new NightlyPlayers({
    enabled: over.enabled ?? true,
    holder: () => w.holder,
    playersDir: 'V:\\ffw\\players',
    procs: async () => w.procs,
    priorityOf: (pid) => (w.procs.some((p) => p.pid === pid) ? (w.pri.get(pid) ?? NORMAL) : undefined),
    setPriority: (pid, p) => {
      w.sets.push([pid, p]);
      if (!over.refuse) w.pri.set(pid, p);
      return !over.refuse;
    },
    pausedSessions: () => w.paused,
    now: () => w.now,
    log: (l) => w.lines.push(l),
  });
  return { w, n };
}

test("w11662: only the battery's own players are raised, each once", async () => {
  const { w, n } = world();
  w.procs.push(player(20, 10), player(30, 99), { pid: 40, ppid: 10, name: 'rustc.exe', cmd: 'rustc' }, { pid: 41, ppid: 10, name: 'bash.exe', cmd: 'bash -c finalfactory.exe' });
  await n.tick();
  await n.tick();
  assert.deepEqual(w.sets, [[20, ABOVE]]);
  w.procs.push({ pid: 50, ppid: 10, name: 'python.exe', cmd: 'python lab.py' }, player(51, 50, 'a'));
  await n.tick();
  assert.deepEqual(w.sets, [[20, ABOVE], [51, ABOVE]]);
});

test("w11662: the players the broker started are the night's by their slot, though no parent leads to it", async () => {
  const { w, n } = world();
  w.procs.push(brokered(20), brokered(21, 'slot2-1'), brokered(22, 'slot1-0'), brokered(23, 'slot22-0'));
  await n.tick();
  assert.deepEqual(w.sets, [[20, ABOVE], [21, ABOVE]]);
  w.holder = undefined;
  await n.tick();
  assert.deepEqual(w.sets.slice(2), [[20, NORMAL], [21, NORMAL]]);
  assert.match(w.lines.at(-1)!, /: 2 of 2 play-test player\(s\) seen raised to AboveNormal;/);
});

test('w11662: a slot matches in any case, with either slash and in quotes, and only as the executable', () => {
  const at = (cmd: string, sandboxes = ['slot2']) => inSlotOf({ pid: 1, ppid: 0, cmd }, 'V:\\ffw\\players\\', sandboxes);
  assert.ok(at('"v:/FFW/Players/Slot2-1/player/FinalFactory.exe" -x'));
  assert.ok(!at('C:\\game\\finalfactory.exe -logFile V:\\ffw\\players\\slot2-0\\x.log'));
  assert.ok(!at('V:\\ffw\\players\\slot2-0\\player\\finalfactory.exe', []));
  assert.ok(!inSlotOf(brokered(1), undefined, ['slot2']));
});

test('w11662: nothing is raised with no nightly ticket, or where it is off', async () => {
  for (const enabled of [true, false]) {
    const { w, n } = world({ enabled });
    if (enabled) w.holder = undefined;
    w.procs.push(player(20, 10));
    await n.tick();
    assert.deepEqual(w.sets, []);
  }
});

test('w11662: a player still running after the night goes back to Normal, also one raised before a daemon restart', async () => {
  const { w, n } = world();
  w.procs.push(player(20, 10), player(21, 10, 'a'));
  w.pri.set(21, ABOVE);
  await n.tick();
  assert.deepEqual(w.sets, [[20, ABOVE]]);
  w.holder = undefined;
  await n.tick();
  assert.deepEqual(w.sets.slice(1), [[20, NORMAL], [21, NORMAL]]);
  await n.tick();
  assert.equal(w.sets.length, 3);
});

test('w11662: a priority somebody chose is left alone', async () => {
  const { w, n } = world();
  w.procs.push(player(20, 10));
  w.pri.set(20, BELOW);
  await n.tick();
  await n.tick();
  w.holder = undefined;
  await n.tick();
  assert.deepEqual(w.sets, []);
  assert.equal(w.lines.filter((l) => /left alone/.test(l)).length, 1);
  assert.match(w.lines.at(-1)!, /: 0 of 1 play-test player\(s\) seen raised to AboveNormal, 1 left at a priority somebody chose;/);
});

test('w11662: a reused pid is not taken for the player that had it', async () => {
  const { w, n } = world();
  w.procs.push(player(20, 10));
  await n.tick();
  w.procs = [w.procs[0], { pid: 20, ppid: 1, name: 'notepad.exe', cmd: 'notepad' }];
  w.holder = undefined;
  await n.tick();
  assert.deepEqual(w.sets, [[20, ABOVE]]);
  w.holder = night;
  w.pri.delete(20);
  w.procs = [w.procs[0], player(20, 10, 'b')];
  await n.tick();
  assert.deepEqual(w.sets, [[20, ABOVE], [20, ABOVE]]);
});

test('w11662: a refused raise is said once per player', async () => {
  const { w, n } = world({ refuse: true });
  w.procs.push(player(20, 10));
  await n.tick();
  await n.tick();
  assert.equal(w.lines.filter((l) => /could not raise/.test(l)).length, 1);
});

test('w11662: the end of the night says how many were raised and how long each session was held back', async () => {
  const { w, n } = world();
  w.procs.push(player(20, 10));
  await n.tick();
  w.paused = ['aaaaaaaa-1', 'bbbbbbbb-2', 'aaaaaaaa-1'];
  w.now = 60_000;
  await n.tick();
  w.paused = ['aaaaaaaa-1'];
  w.now = 120_000;
  await n.tick();
  w.paused = [];
  w.now = 180_000;
  await n.tick();
  w.holder = undefined;
  await n.tick();
  assert.equal(
    w.lines.at(-1),
    'nightly players: t1: over after 3.0 min: 1 of 1 play-test player(s) seen raised to AboveNormal; other sessions had a build tool paused for 2.0 min (session aaaaaaaa 2.0 min, session bbbbbbbb 1.0 min)',
  );
});
