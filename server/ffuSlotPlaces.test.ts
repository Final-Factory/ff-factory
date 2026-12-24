import { NOW, world, at, own } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DAEMON_BACK_MS, LOCK_LONG_TAG, LOOK_LOCK, ffuSlotBrokered, ffuSlotMain, readSlotState, releaseSlot, sessionPriority, slotCheckout, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { PLACES_DIR, REFUSAL_FRESH_MS, lookWithoutRun, readPlace } from '../machine/ffuSlotPlaces.ts';
import { RpcDropped, RpcRefused, RpcUnavailable } from '../machine/daemonRpc.ts';

/** w10397: a waiter's place outlives a held lock and a daemon restart; a waiter's look costs no git while the last refusal stands. */

const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'];
const owners = Object.fromEntries(live.map((s) => [s, own('active')]));
const MIN = 60_000;
const base = (root: string) => path.join(root, 'ffu-sandboxes');

/** The deps, with the git runs counted. */
function counted(d: FfuSlotDeps) {
  const git = d.git;
  const n = { git: 0 };
  d.git = (...a) => (n.git++, git(...a));
  d.refusalFreshMs = REFUSAL_FRESH_MS;
  return n;
}

test('w10397: a waiter kept from the lock for over 30 min keeps its place', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + MIN, { live, owners, max: 1 })), 4);
  // Another process holds the lock from here on; each of b's looks waits its 10 min for nothing.
  const lock = path.join(base(root), '.lock');
  let clock = NOW + 2 * MIN;
  for (let look = 0; look < 4; look++) {
    fs.rmSync(lock, { recursive: true, force: true });
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner'), `x pid=${process.pid}\n`);
    fs.utimesSync(lock, clock / 1000, clock / 1000);
    const b = at(root, 'bbbb2222', clock, { live, owners, max: 1 });
    b.now = () => clock;
    b.sleep = () => void (clock += 10_000);
    b.pidRuns = () => true;
    assert.equal(ffuSlotMain(['take'], b), 3, b.said.join(''));
  }
  assert.ok(clock > NOW + 41 * MIN);
  fs.rmSync(lock, { recursive: true });
  assert.equal(ffuSlotMain(['take'], at(root, 'cccc3333', clock + 1000, { live, owners, max: 1 })), 4);
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', clock + 2000, { live, owners, max: 1 })), 4);
  assert.deepEqual(readSlotState(root).waiters?.map((w) => [w.session, w.since]), [['bbbb2222', new Date(NOW + MIN).toISOString()], ['cccc3333', new Date(clock + 1000).toISOString()]]);
});

test('w10397: a worker whose first looks never got the lock is in line from when it first asked; a taken slot ends its place', (t) => {
  const { root, remote } = world(t);
  const a = at(root, 'aaaa1111', NOW, { live, owners, max: 1 });
  takeSlot(a, { remote });
  fs.mkdirSync(path.join(base(root), PLACES_DIR), { recursive: true });
  fs.writeFileSync(path.join(base(root), PLACES_DIR, 'bbbb2222'), `since=${NOW + MIN} seen=${NOW + 11 * MIN}\n`);
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + 12 * MIN, { live, owners, max: 1 })), 4);
  assert.equal(readSlotState(root).waiters?.[0].since, new Date(NOW + MIN).toISOString());
  releaseSlot(at(root, 'aaaa1111', NOW + 13 * MIN, { live, owners, max: 1 }));
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + 14 * MIN, { live, owners, max: 1 })), 0);
  assert.equal(readPlace(base(root), 'bbbb2222'), undefined);
});

test('w10397: while the slots are as judged, later looks run no git and take no lock; a release, time or a higher priority judges again', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  const look = (session: string, when: number, o = owners) => {
    const d = at(root, session, when, { live, owners: o, max: 1 });
    const n = counted(d);
    const code = ffuSlotMain(['take'], d);
    return { code, git: n.git, judged: readSlotState(root).refused?.at === new Date(when).toISOString(), said: d.said.join('') };
  };
  const first = look('bbbb2222', NOW + MIN);
  assert.equal(first.code, 4);
  assert.ok(first.judged);
  const again = look('bbbb2222', NOW + MIN + 30_000);
  assert.deepEqual([again.code, again.git], [4, 0]);
  assert.match(again.said, /all 1 ffu slots are held/);
  assert.equal(readPlace(base(root), 'bbbb2222')?.seen, NOW + MIN + 30_000, 'it still counts as asking');
  // A newcomer joins the line under the lock, without judging the slots.
  const c = look('cccc3333', NOW + MIN + 31_000);
  assert.deepEqual([c.code, c.git], [4, 0]);
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222', 'cccc3333']);
  const urgent = structuredClone(owners);
  urgent.dddd4444.requests[0].priority = 'urgent';
  assert.ok(look('dddd4444', NOW + MIN + 32_000, urgent).judged, 'a more urgent worker is judged itself');
  assert.ok(look('bbbb2222', NOW + 4 * MIN).judged, 'too old');
  releaseSlot(at(root, 'aaaa1111', NOW + 4 * MIN + 1000, { live, owners, max: 1 }));
  assert.equal(look('dddd4444', NOW + 4 * MIN + 2000, urgent).code, 0, 'a freed slot is taken at once');
});

test('w10397: a refusal judged on a partial process list is not remembered', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  const b = Object.assign(at(root, 'bbbb2222', NOW + MIN, { live, owners, max: 1 }), { partialView: () => 'partial' });
  counted(b);
  assert.equal(ffuSlotMain(['take'], b), 4);
  assert.equal(readSlotState(root).refused, undefined);
});

test("w10397: the daemon answers a waiter's look without a process, and stamps its place", async (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  const b = at(root, 'bbbb2222', NOW + MIN, { live, owners, max: 1 });
  counted(b);
  assert.equal(ffuSlotMain(['take'], b), 4);
  const factsFile = path.join(root, 'facts.json');
  fs.writeFileSync(factsFile, JSON.stringify(b.facts));
  const look = (session: string, now: number) =>
    lookWithoutRun({ base: base(root), factsFile, session, max: 1, rank: sessionPriority, state: (x) => JSON.parse(x), now: () => now, keepMs: 30 * MIN });
  assert.match((await look('bbbb2222', NOW + MIN + 20_000)) ?? '', /all 1 ffu slots are held/);
  assert.equal(readPlace(base(root), 'bbbb2222')?.seen, NOW + MIN + 20_000);
  assert.equal(await look('cccc3333', NOW + MIN + 20_000), undefined, 'not in line yet: a real look');
  assert.equal(await look('bbbb2222', NOW + MIN + REFUSAL_FRESH_MS), undefined, 'too old: a real look');
});

test('w10397: take --wait outlives a daemon restart, for what is left of its wait', async (t) => {
  const { root } = world(t);
  const run = async (argv: string[], answers: (Error | { code: number; slot?: string; say: string })[]) => {
    let clock = NOW;
    const d = at(root, 'bbbb2222', NOW, { live, owners });
    d.now = () => clock;
    const asked: unknown[] = [];
    let locals = 0;
    const call = async (body: Record<string, unknown>) => {
      asked.push(body.wait);
      const a = answers.length > 1 ? answers.shift()! : answers[0];
      if (asked.length === 1) clock += 10 * MIN;
      if (a instanceof Error) throw a;
      return a;
    };
    const code = await ffuSlotBrokered(argv, d, call, () => (locals++, 42), async (ms) => void (clock += ms));
    return { code, asked, locals, said: d.said.join(''), took: clock - NOW };
  };
  const dropped = new RpcDropped('the daemon dropped ffu/slot before answering: read ECONNRESET');
  const back = await run(['take', '--wait', '60'], [dropped, new RpcUnavailable('refused'), new RpcRefused('no such call', 404), { code: 4, say: 'ffu-slot: held\n' }]);
  assert.deepEqual([back.code, back.locals, back.asked], [4, 0, [60, 50, 50, 50]]);
  assert.match(back.said, /restarting; asking again/);
  const gone = await run(['take', '--wait', '60'], [dropped, new RpcUnavailable('refused')]);
  assert.deepEqual([gone.code, gone.locals], [3, 0], 'a daemon that stays away ends the wait');
  assert.ok(gone.took >= 10 * MIN + DAEMON_BACK_MS && gone.took < 11 * MIN + DAEMON_BACK_MS, String(gone.took));
  const release = await run(['release'], [dropped]);
  assert.deepEqual([release.code, release.asked.length], [3, 1], 'only a take is asked again');
});

test('w10397: a lock held long is said', (t) => {
  const { root, remote } = world(t);
  const a = at(root, 'aaaa1111', NOW, { live, owners });
  let clock = NOW;
  a.now = () => clock;
  const git = a.git;
  a.git = (...x) => ((clock += 5000), git(...x));
  takeSlot(a, { remote });
  assert.match(a.said.join(''), new RegExp(`${LOCK_LONG_TAG} \\d+ s \\(git \\S+( \\(GitHub\\))? x\\d+ \\d+\\.\\d s`), 'with its slowest steps');
});

test("w10397: a take that finds every slot held judges them outside the slots' lock, and a release goes through meanwhile", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote });
  takeSlot(at(root, 'cccc3333', NOW + 1000, { live, owners, max: 2 }), { remote });
  // One holder stopped with work it did not push: judging its slot reads git.
  fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), 'unsaved.rs'), '// work\n');
  const lock = path.join(base(root), '.lock');
  const b = at(root, 'bbbb2222', NOW + 2 * MIN, { live: live.filter((s) => s !== 'cccc3333'), owners, max: 2 });
  const under: string[] = [];
  let steps = 0;
  const git = b.git;
  b.git = (...x) => {
    steps++;
    if (fs.existsSync(lock)) under.push(x[0].join(' '));
    return git(...x);
  };
  b.procs = () => {
    steps++;
    if (fs.existsSync(lock)) under.push('process list');
    return [];
  };
  assert.throws(() => takeSlot(b, { remote }), /all 2 ffu slots are held/);
  assert.ok(steps > 0);
  assert.deepEqual(under, []);
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222']);
  // Another take is looking (it holds the looks' lock): a release does not wait for it.
  fs.mkdirSync(path.join(base(root), LOOK_LOCK.lock));
  const a = at(root, 'aaaa1111', NOW + 11 * MIN, { live, owners, max: 2 });
  a.sleep = () => assert.fail('the release waited');
  releaseSlot(a);
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.holder, undefined);
});

test('w10397: a take refused because every holder runs starts no git, however old the refs; one whose slots need git to judge fetches first', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  const fetchHead = path.join(base(root), 'repo', 'FETCH_HEAD');
  const hourAgo = (NOW - 60 * MIN) / 1000;
  fs.utimesSync(fetchHead, hourAgo, hourAgo);
  const counted = (d: FfuSlotDeps) => {
    const calls: string[] = [];
    const git = d.git;
    d.git = (...x) => {
      calls.push(x[0].join(' '));
      return git(...x);
    };
    return calls;
  };
  const b = at(root, 'bbbb2222', NOW + 5 * MIN, { live, owners, max: 1 });
  const calls = counted(b);
  assert.throws(() => takeSlot(b, { remote }), /all 1 ffu slots are held \(slot1: held by aaaa1111, which runs/);
  assert.deepEqual(calls, []);
  // Its holder stopped: whether its work is pushed decides, so the refs are fetched before the slot is judged.
  const c = at(root, 'bbbb2222', NOW + 6 * MIN, { live: live.filter((x) => x !== 'aaaa1111'), owners, max: 1 });
  const more = counted(c);
  assert.equal(takeSlot(c, { remote }), 'slot1');
  const fetched = more.findIndex((x) => x.startsWith('fetch') && x.endsWith('origin'));
  assert.ok(fetched >= 0);
  assert.ok(!more.slice(0, fetched).some((x) => x.startsWith('status')), 'no slot judged on the old refs');
});

test("w10397: a take that can have a slot fetches outside the slots' lock, in line meanwhile, and gets the newest commits", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  releaseSlot(at(root, 'aaaa1111', NOW + 1000, { live, owners, max: 1 }));
  // Refs fetched just before it asked: fresh enough to judge the slots by, too old to be handed one.
  fs.utimesSync(path.join(base(root), 'repo', 'FETCH_HEAD'), (NOW + 1000) / 1000, (NOW + 1000) / 1000);
  const b = at(root, 'bbbb2222', NOW + 2000, { live, owners, max: 1 });
  const git = b.git;
  let fetches = 0;
  b.git = (...x) => {
    if (x[0].includes('fetch') && x[1] === path.join(base(root), 'repo')) {
      fetches++;
      assert.ok(!fs.existsSync(path.join(base(root), '.lock')), 'not under the lock');
      assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222'], 'in line while it fetches');
    }
    return git(...x);
  };
  assert.equal(takeSlot(b, { remote }), 'slot1');
  assert.equal(fetches, 1);
  assert.deepEqual(readSlotState(root).waiters ?? [], []);
});
