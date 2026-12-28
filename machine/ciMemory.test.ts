import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchQuiet, PAUSE_CAP_MS, quietBuilds, type QuietBuild, type QuietState } from './benchQuiet.ts';
import { ciMemoryDefaultOf, ciMemoryMarks } from '../shared/ciMemorySetting.ts';
import { CiMemory, ciMemoryAvailGB, PLACE_KEPT_MS } from './ciMemory.ts';
import { memOfPids, parseByteLines, parsePsMem } from './procMemory.ts';
import type { ProcessThrottleEvent } from '../shared/processThrottle.ts';
import type { Proc } from './unity.ts';
import { fencedPs } from '../server/testProcs.ts';

// w10898: beside a CI job a build starts only when there is memory for it, in order. Marks 8 and 12 GB: 4 GB a build.
const b = (session: string, heldGB = 0, compiling = true): QuietBuild => ({ session, heldGB, compiling });

function kit() {
  const k = { t: Date.parse('2026-12-24T06:00:00Z'), avail: 20 as number | undefined, jobs: 1 as number | undefined, marks: '8/12' };
  const ci = new CiMemory({ settings: () => ciMemoryMarks(k.marks), ciJobs: () => k.jobs, availGB: () => k.avail, now: () => k.t });
  /** One 5 s look: the sessions that wait. */
  const look = (avail: number, ...builds: QuietBuild[]) => {
    k.t += 5_000;
    k.avail = avail;
    return [...ci.holder()!.hold!(builds).keys()];
  };
  return { k, ci, look };
}

test('builds already running when a CI job starts go on; a new one waits until its memory fits beside them', () => {
  const { look } = kit();
  assert.deepEqual(look(13, b('a', 1), b('b', 3)), [], 'nothing that runs is interrupted');
  // 13 - 8 leaves 5; a may still take 3 and b 1, so 1 is left
  assert.deepEqual(look(13, b('a', 1), b('b', 3), b('c')), ['c']);
  assert.deepEqual(look(15.9, b('a', 1), b('b', 3), b('c')), ['c']);
  assert.deepEqual(look(16, b('a', 1), b('b', 3), b('c')), []);
});

test('two that come at once do not both take the same free memory', () => {
  const { look } = kit();
  look(20);
  assert.deepEqual(look(13, b('a'), b('b')), ['b']);
  assert.deepEqual(look(14.9, b('a', 1), b('b')), ['b'], 'a may still grow by 3');
  assert.deepEqual(look(14.9, b('a', 1, false), b('b')), [], 'a only runs its tests now');
});

test('the reason counts what running builds may still take, so it never names less than what is free', () => {
  const { k, ci, look } = kit();
  look(20);
  look(12.5, b('a'));
  assert.deepEqual(look(12.5, b('a'), b('b')), ['b']);
  assert.match(ci.holder()!.hold!([b('a'), b('b')]).get('b')!, /12\.5 GB free, it starts when 16\.0 GB is there, next in line/);
  k.t += 1;
  assert.deepEqual(look(16, b('a'), b('b')), []);
});

test('the queue is in order: a small build never passes one that waits for more, and the reason says its place', () => {
  const { k, ci, look } = kit();
  look(20);
  assert.deepEqual(look(9, b('large')), ['large']);
  assert.deepEqual(look(10.5, b('small', 3), b('large')), ['large', 'small'], 'small needs 2 GB and has them, but came later');
  const why = ci.holder()!.hold!([b('small', 3), b('large')]);
  assert.equal(why.get('large'), 'waits for memory beside a CI job (10.5 GB free, it starts when 12.0 GB is there, next in line)');
  assert.equal(why.get('small'), 'waits for memory beside a CI job (10.5 GB free, it starts when 14.0 GB is there, 1 build ahead of it)');
  k.t += 1;
  assert.deepEqual(look(12, b('small', 3), b('large')), ['small']);
});

test('below the lower mark every build waits, and they go on one by one, the oldest first', () => {
  const { look } = kit();
  look(20, b('a', 3), b('b', 3), b('c', 3));
  assert.deepEqual(look(7.9, b('a', 3), b('b', 3), b('c', 3)), ['a', 'b', 'c']);
  // what they hold themselves counts: 2026-12-24 they stood still for 12 GB while holding 8 GB
  assert.deepEqual(look(10, b('a', 3), b('b', 3), b('c', 3)), ['b', 'c']);
  assert.deepEqual(look(7, b('a', 5), b('b', 3), b('c', 3)), ['a', 'b', 'c'], 'the lower mark holds for the one that went on too');
});

test('every build is let go in the end: after the 15-minute cap it goes first and needs no room', () => {
  const { k, look } = kit();
  look(20);
  assert.deepEqual(look(8.5, b('a')), ['a']);
  k.t += PAUSE_CAP_MS - 10_000;
  assert.deepEqual(look(8.5, b('a'), b('b')), ['a', 'b']);
  assert.deepEqual(look(8.5, b('a'), b('b')), ['b'], 'a waited 15 minutes, b has not');
  k.t += PAUSE_CAP_MS;
  assert.deepEqual(look(8.5, b('a'), b('b')), ['b'], 'one at a time goes without room');
  assert.deepEqual(look(8.5, b('a', 1, false), b('b')), [], 'a compiles no more');
});

test('builds that hold 4 GB each still go on one by one: the room each was given stays taken', () => {
  const { look } = kit();
  const all = [b('a', 4), b('b', 4), b('c', 4)];
  look(20, ...all);
  look(7.5, ...all);
  for (let i = 0; i < 4; i++) assert.deepEqual(look(10, ...all), ['b', 'c']);
  assert.deepEqual(look(10, b('a', 6), b('b', 4), b('c', 4)), ['c'], 'a has taken its room');
});

test('a session that only ran tests for a while queues again, and one below the lower mark does too', () => {
  const { k, look } = kit();
  look(20, b('a'));
  look(9, b('a'), b('w'));
  k.t += PLACE_KEPT_MS;
  assert.deepEqual(look(9, b('a', 0, false), b('w')), ['w']);
  assert.deepEqual(look(9, b('a'), b('w')), ['w', 'a']);
  const two = kit();
  two.look(20, b('a'));
  two.look(7.5, b('a', 0, false));
  assert.deepEqual(two.look(8.1, b('a')), ['a']);
});

test('a short gap between two cargo runs keeps the place; a stopped worker leaves it', () => {
  const { k, look } = kit();
  look(20);
  assert.deepEqual(look(9, b('a'), b('b')), ['a', 'b']);
  look(9, b('b'));
  assert.deepEqual(look(12, b('b'), b('a')), ['b'], 'a is still first');
  k.t += PLACE_KEPT_MS;
  assert.deepEqual(look(12, b('b')), [], 'a is gone and holds nothing back');
  assert.deepEqual(look(12, b('b'), b('a')), ['a'], 'a new build of a comes last');
});

test('a cargo that has not started a compiler is not held: it may hold the package lock CI needs', () => {
  const { look } = kit();
  look(20);
  assert.deepEqual(look(7, b('a', 0, false)), []);
  assert.deepEqual(look(7, b('a')), ['a']);
});

test('no CI job, or jobs or memory not known, holds nothing; only the end of the CI job clears the queue', () => {
  const { k, ci, look } = kit();
  look(20);
  look(9, b('a'));
  for (const [jobs, avail] of [[undefined, 3], [1, undefined]] as const) {
    k.jobs = jobs;
    k.avail = avail;
    assert.equal(ci.holder(), undefined);
  }
  k.jobs = 1;
  assert.deepEqual(look(9, b('a')), ['a'], 'it still waits');
  k.jobs = 0;
  assert.equal(ci.holder(), undefined);
  k.jobs = 1;
  assert.deepEqual(look(9, b('a')), [], 'it ran when this job started');
});

test('the ticket stays while a build waits and is renewed after, so the cap counts anew', () => {
  const { k, ci, look } = kit();
  look(20);
  const first = ci.holder()!.ticket;
  look(9, b('a'));
  look(11.9, b('a'));
  assert.equal(ci.holder()!.ticket, first);
  look(12, b('a'));
  k.t += 5_000;
  assert.notEqual(ci.holder()!.ticket, first);
});

test('quietBuilds adds up each session and tells cargo alone from a compiler', () => {
  const picks = [
    { pid: 1, image: 'cargo', session: 'a' },
    { pid: 2, image: 'rustc', session: 'a' },
    { pid: 3, image: 'cargo-clippy', session: 'b' },
  ];
  assert.deepEqual(quietBuilds(picks, new Map([[1, 0.5], [2, 3]])), [b('a', 3.5), b('b', 0, false)]);
});

test("BenchQuiet pauses only the build that waits, tells its session why, and resumes it in its turn", async () => {
  const { k, ci } = kit();
  let procs: Proc[] = [
    { pid: 10, ppid: 1, cmd: 'cargo build' },
    { pid: 11, ppid: 10, cmd: 'rustc --crate-name a' },
  ];
  const stopped = new Set<number>();
  const events: ProcessThrottleEvent[] = [];
  let file: QuietState | undefined;
  const q = new BenchQuiet({
    mode: 'enforce',
    holder: () => ci.holder(),
    procs: async () => procs,
    envOf: async (pids) => new Map(pids.map((p) => [p, { session: p < 20 ? 'aaaa' : 'bbbb' }])),
    memOf: async (pids) => new Map(pids.map((p) => [p, p === 11 ? 3 : 0.1])),
    log: () => undefined,
    onEvent: (e) => events.push(e),
    signal: async (ts, resume) => ts.map((x) => (resume ? stopped.delete(x.pid) : stopped.add(x.pid), { pid: x.pid, status: 'done' as const, id: '1' })),
    read: () => file,
    write: (s) => ((file = structuredClone(s)), true),
    now: () => k.t,
  });
  const tick = async (avail: number) => {
    k.t += 5_000;
    k.avail = avail;
    await q.tick();
    return [...stopped].sort();
  };
  assert.deepEqual(await tick(11), []);
  procs = [...procs, { pid: 20, ppid: 1, cmd: 'cargo test' }, { pid: 21, ppid: 20, cmd: 'rustc --crate-name b' }];
  assert.deepEqual(await tick(11), [20, 21]);
  assert.equal(events.at(-1)!.session, 'bbbb');
  assert.match(events.at(-1)!.why!, /^waits for memory beside a CI job \(11\.0 GB free.*next in line\), up to 15 min$/);
  assert.deepEqual(await tick(13), []);
  assert.deepEqual(file!.first, {}, 'paused again later, it gets its whole 15 minutes');
  // under the lower mark both stop; at the cap both run again even with no memory
  assert.deepEqual(await tick(6), [10, 11, 20, 21]);
  k.t += PAUSE_CAP_MS;
  assert.deepEqual(await tick(6), []);
  // memory came back for a while: what ran on past its cap can be paused again
  assert.deepEqual(await tick(30), []);
  assert.deepEqual(await tick(6), [10, 11, 20, 21]);
  // a second cargo that still resolves its packages is not stopped with the rest
  procs = [...procs, { pid: 22, ppid: 1, cmd: 'cargo check' }];
  assert.deepEqual(await tick(6), [10, 11, 20, 21]);
  k.jobs = 0;
  assert.deepEqual(await tick(6), []);
});

test('memory per process reads the answer of each system, and this process', async (t) => {
  fencedPs(t);
  assert.deepEqual([...parsePsMem('  12 1048576\n 13  524288\n')], [[12, 1], [13, 0.5]]);
  assert.deepEqual([...parseByteLines('12 1073741824\r\n13 536870912\r\n')], [[12, 1], [13, 0.5]]);
  const own = (await memOfPids(process.platform, [process.pid])).get(process.pid);
  assert.ok(own && own > 0.01 && own < 8, String(own));
  assert.deepEqual([...(await memOfPids(process.platform, []))], []);
});

test('the marks are read at every look: other marks hold at once, and off lets every build go and forgets the queue', () => {
  const { k, ci, look } = kit();
  look(20);
  assert.deepEqual(look(10, b('a')), ['a']);
  k.marks = '6/8';
  assert.deepEqual(look(10, b('a')), [], '10 GB leaves room above 6/8');
  k.marks = 'off';
  assert.equal(ci.holder(), undefined);
  k.marks = '8/12';
  assert.deepEqual(look(10, b('a')), [], 'it already ran when the marks came back');
});

test('w11439: Windows CiMemory uses free commit charge (falling back to RAM) and BEAST defaults to 18/24', () => {
  const GB = 1024 ** 3;
  // BEAST at 14:43:47Z (run 51794822593): 114.5 of 127.8 GB committed (13.3 GB free commit), even if physical RAM read 9.2 GB.
  const winAvail = ciMemoryAvailGB('win32', { availGB: 9.2 }, { committedBytes: 114.5 * GB, limitBytes: 127.8 * GB });
  assert.ok(Math.abs((winAvail ?? 0) - 13.3) < 0.01);
  // Missing commit read on Windows falls back to mem.availGB; Linux always uses mem.availGB.
  assert.equal(ciMemoryAvailGB('win32', { availGB: 9.2 }, undefined), 9.2);
  assert.equal(ciMemoryAvailGB('linux', { availGB: 9.2 }, { committedBytes: 114.5 * GB, limitBytes: 127.8 * GB }), 9.2);

  // BEAST default marks 18/24 hold all 4 worker builds when commit hits 114.5/127.8 GB (13.3 GB free) beside CI,
  // and release them one-by-one in FIFO order once free commit recovers to >= 24 GB.
  assert.equal(ciMemoryDefaultOf('beast'), '18/24');
  let t = Date.parse('2026-12-25T14:41:51Z');
  let avail = 21.9; // 105.9/127.8 GB committed
  const ci = new CiMemory({ settings: () => ciMemoryMarks(ciMemoryDefaultOf('beast')), ciJobs: () => 1, availGB: () => avail, now: () => t });
  const step = (freeGB: number, ...builds: QuietBuild[]) => {
    t += 5_000;
    avail = freeGB;
    return [...ci.holder()!.hold!(builds).keys()];
  };
  // 14:41:51Z: 21.9 GB free commit, s1 already compiling when CI starts; new s2 waits (needs 24 GB)
  assert.deepEqual(step(21.9, b('s1', 2)), []);
  assert.deepEqual(step(21.9, b('s1', 2), b('s2', 0)), ['s2']);
  // 14:43:47Z: 13.3 GB free (< 18 GB lower mark) -> all 4 worker builds held so CI has commit room
  assert.deepEqual(step(13.3, b('s1', 2), b('s2', 1), b('s3', 1), b('s4', 1)), ['s1', 's2', 's3', 's4']);
  // Commit recovers to 24 GB free -> oldest (s1, needs 4 GB to reach 6 GB room) resumes first; others stay queued
  assert.deepEqual(step(24.0, b('s1', 2), b('s2', 1), b('s3', 1), b('s4', 1)), ['s2', 's3', 's4']);
});
