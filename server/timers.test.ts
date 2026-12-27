import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TIMER_LIMITS, Timers, findOverlapsFor, findTimerOverlaps, nextDaily, nextMonthly, scheduleText, type TimerAuthority, type TimerHost } from './timers.ts';

const T0 = Date.parse('2026-10-04T12:00:00Z');
const MIN = 60_000;

/** A clock, a host with two orchestrators ("orch", "other") whose busy flag a test sets, and the messages delivered. */
function setup(t: { after: (fn: () => void) => void }, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-timers-'))) {
  const file = path.join(dir, 'timers.json');
  const sent: { id: string; text: string; authority?: TimerAuthority }[] = [];
  const busy = new Set<string>();
  const clock = { now: T0 };
  let refuse = false;
  const host: TimerHost = {
    exists: (id) => id === 'orch' || id === 'other',
    busy: (id) => busy.has(id),
    deliver: (id, text, authority) => {
      if (refuse) throw new Error('the agent limit');
      sent.push({ id, text, ...(authority ? { authority } : {}) });
    },
  };
  const make = () => {
    const ts = new Timers(host, file);
    ts.now = () => clock.now;
    ts.random = () => 0.5;
    return ts;
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { make, sent, busy, clock, file, dir, setRefuse: (v: boolean) => (refuse = v), advance: (ms: number) => (clock.now += ms) };
}

test('timers: every N minutes fires again and again, untouched by anything but cancel', (t) => {
  const { make, sent, advance } = setup(t);
  const ts = make();
  const timer = ts.create('orch', { title: 'FFBox desync scan', note: 'Check FFBox for new desync PRs.', schedule: { every_minutes: 60 } }, 'lothsahn');
  assert.match(timer.id, /^t-[0-9a-f]{8}$/);
  assert.equal(timer.nextFireAt, new Date(T0 + 60 * MIN).toISOString());
  ts.tick();
  assert.equal(sent.length, 0, 'not before its time');
  for (let i = 1; i <= 3; i++) {
    advance(60 * MIN);
    ts.tick();
    assert.equal(sent.length, i, `fire ${i}`);
  }
  assert.match(sent[0].text, /^\[timer t-[0-9a-f]{8} "FFBox desync scan"\] Check FFBox for new desync PRs\./);
  assert.match(sent[0].text, /carries no one's authority/);
  assert.equal(ts.list('orch')[0].fires, 3);
  ts.cancel('orch', timer.id);
  advance(120 * MIN);
  ts.tick();
  assert.equal(sent.length, 3, 'cancelled: no more');
  assert.equal(ts.list('orch')[0].state, 'ended');
});

test('timers: a fire while the orchestrator is mid-turn waits for the turn, and fires that pile up are coalesced', (t) => {
  const { make, sent, busy, advance } = setup(t);
  const ts = make();
  ts.create('orch', { title: 'scan', note: 'scan it', schedule: { every_minutes: 10 } }, 'ben');
  ts.create('orch', { title: 'tidy', note: 'tidy up', schedule: { every_minutes: 10 } }, 'ben');
  busy.add('orch');
  advance(10 * MIN);
  ts.tick();
  advance(10 * MIN);
  ts.tick();
  assert.equal(sent.length, 0, 'never into a running turn');
  assert.deepEqual(ts.list('orch').map((x) => x.pending), [2, 2]);
  busy.delete('orch');
  ts.turnEnded('orch');
  assert.equal(sent.length, 1, 'one message after the turn, for both timers');
  assert.match(sent[0].text, /\[timer t-\w+ "scan"\] scan it\n\(fired 2 times since it was last delivered\)/);
  assert.match(sent[0].text, /\[timer t-\w+ "tidy"\] tidy up/);
  ts.turnEnded('orch');
  assert.equal(sent.length, 1, 'never twice');
  // skip_if_busy: a fire during a turn is skipped, not delivered after it.
  const skip = ts.create('other', { title: 'pulse', note: 'p', schedule: { every_minutes: 5 }, skip_if_busy: true }, 'ben');
  busy.add('other');
  advance(5 * MIN);
  ts.tick();
  busy.delete('other');
  ts.turnEnded('other');
  assert.equal(sent.filter((m) => m.id === 'other').length, 0);
  assert.equal(ts.list('other').find((x) => x.id === skip.id)!.skipped, 1);
});

test('timers: survive a restart, and what came due while FF Factory was down is delivered once with the missed count', (t) => {
  const s = setup(t);
  const before = s.make();
  const every = before.create('orch', { title: 'hourly', note: 'look', schedule: { every_minutes: 60 } }, 'ben');
  const once = before.create('orch', { title: 'once', note: 'one shot', schedule: { at: new Date(T0 + 30 * MIN).toISOString() } }, 'ben');
  before.stop();
  // Down for five hours.
  s.advance(5 * 60 * MIN + 5 * MIN);
  const after = s.make();
  assert.equal(after.start(), 2, 'both loaded from data/timers.json');
  after.stop();
  assert.equal(s.sent.length, 1, 'one message for everything that came due');
  assert.match(s.sent[0].text, /"hourly"\] look\n\(5 fire\(s\) missed while FF Factory was down\)/);
  assert.match(s.sent[0].text, /"once"\] one shot\n\(1 fire\(s\) missed while FF Factory was down; its one fire: it has ended\)/);
  const list = after.list('orch');
  const h = list.find((x) => x.id === every.id)!;
  assert.equal(h.state, 'active');
  assert.ok(Date.parse(h.nextFireAt!) > s.clock.now, 'the next fire is in the future, not a burst of the missed ones');
  assert.equal(list.find((x) => x.id === once.id)!.state, 'ended');
  // The file is the durable writer's: a third start reads the same timers.
  const third = s.make();
  assert.equal(third.start(), 2);
  third.stop();
});

test('timers: caps, schedules and what is refused', (t) => {
  const { make, advance } = setup(t);
  const ts = make();
  assert.throws(() => ts.create('orch', { title: 'x', note: 'y', schedule: { every_minutes: 4 } }, 'ben'), /at least|from 5/);
  assert.throws(() => ts.create('orch', { title: 'x', note: 'y', schedule: {} }, 'ben'), /exactly one of/);
  assert.throws(() => ts.create('orch', { title: 'x', note: 'y', schedule: { every_minutes: 10, daily: '09:00' } }, 'ben'), /exactly one of/);
  assert.throws(() => ts.create('orch', { title: 'x', note: 'y', schedule: { at: '2026-10-04T11:00:00Z' } }, 'ben'), /passed/);
  assert.throws(() => ts.create('orch', { title: 'x', note: 'y', schedule: { daily: '25:00' } }, 'ben'), /HH:MM/);
  assert.throws(() => ts.create('orch', { title: 'x', note: 'y', schedule: { daily: '09:00', tz: 'Mars/Olympus' } }, 'ben'), /IANA/);
  assert.throws(() => ts.create('orch', { title: '', note: 'y', schedule: { every_minutes: 10 } }, 'ben'), /title/);
  assert.throws(() => ts.create('nobody', { title: 'x', note: 'y', schedule: { every_minutes: 10 } }, 'ben'), /no such orchestrator/);
  for (let i = 0; i < TIMER_LIMITS.activePerOwner; i++) ts.create('orch', { title: `t${i}`, note: 'n', schedule: { every_minutes: 60 } }, 'ben');
  assert.throws(() => ts.create('orch', { title: 'one too many', note: 'n', schedule: { every_minutes: 60 } }, 'ben'), /at most 20 are active/);
  // Ownership: another orchestrator can neither see nor touch them.
  const mine = ts.list('orch')[0];
  assert.equal(ts.list('other').length, 0);
  assert.throws(() => ts.cancel('other', mine.id), /no timer .* of yours/);
  assert.throws(() => ts.update('other', mine.id, { enabled: false }), /no timer .* of yours/);
  // A daily time in a zone: the next 09:30 in New York after 12:00Z on 2026-10-04 is 13:30Z the same day (EDT).
  assert.equal(new Date(nextDaily('09:30', 'America/New_York', T0)).toISOString(), '2026-10-04T13:30:00.000Z');
  assert.equal(new Date(nextDaily('09:30', 'Europe/Berlin', T0)).toISOString(), '2026-10-05T07:30:00.000Z');
  // max_fires and until end it.
  const capped = make();
  const two = capped.create('other', { title: 'twice', note: 'n', schedule: { every_minutes: 5 }, max_fires: 2 }, 'ben');
  const until = capped.create('other', { title: 'until', note: 'n', schedule: { every_minutes: 5 }, until: new Date(T0 + 12 * MIN).toISOString() }, 'ben');
  for (let i = 0; i < 4; i++) {
    advance(5 * MIN);
    capped.tick();
  }
  const l = capped.list('other');
  assert.deepEqual([l.find((x) => x.id === two.id)!.endReason, l.find((x) => x.id === two.id)!.fires], ['max_fires', 2]);
  assert.equal(l.find((x) => x.id === until.id)!.endReason, 'until');
});

test('timers: pause and resume; resumed it counts on from now, owing nothing for the pause', (t) => {
  const { make, sent, advance, clock } = setup(t);
  const ts = make();
  const x = ts.create('orch', { title: 'p', note: 'n', schedule: { every_minutes: 10 } }, 'ben');
  ts.update('orch', x.id, { enabled: false });
  advance(60 * MIN);
  ts.tick();
  assert.equal(sent.length, 0, 'paused: nothing');
  ts.update('orch', x.id, { enabled: true });
  assert.equal(ts.list('orch')[0].nextFireAt, new Date(clock.now + 10 * MIN).toISOString());
  advance(10 * MIN);
  ts.tick();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].text, /missed/);
});

test('timers: the budget holds fires past 96 messages a day, coalesced, and the next message says so; a refused delivery is tried again', (t) => {
  const { make, sent, advance, setRefuse } = setup(t);
  const ts = make();
  ts.create('orch', { title: 'fast', note: 'n', schedule: { every_minutes: 5 } }, 'ben');
  for (let i = 0; i < TIMER_LIMITS.deliveriesPerDay; i++) {
    advance(5 * MIN);
    ts.tick();
  }
  assert.equal(sent.length, TIMER_LIMITS.deliveriesPerDay);
  advance(5 * MIN);
  ts.tick();
  advance(5 * MIN);
  ts.tick();
  assert.equal(sent.length, TIMER_LIMITS.deliveriesPerDay, 'held by the budget');
  assert.equal(ts.list('orch')[0].pending, 2, 'coalesced, not dropped');
  // The window moves on: the oldest message leaves it.
  advance(24 * 60 * MIN - 2 * 5 * MIN - 5 * MIN + 1);
  setRefuse(true);
  ts.tick();
  assert.equal(sent.length, TIMER_LIMITS.deliveriesPerDay, 'the agent limit: not delivered, still pending');
  setRefuse(false);
  ts.tick();
  const last = sent.at(-1)!.text;
  assert.match(last, /waited for the timer budget/);
});

test('timers: a new conversation keeps them (rehome to the new session)', (t) => {
  const { make } = setup(t);
  const ts = make();
  const x = ts.create('orch', { title: 'keep me', note: 'n', schedule: { every_minutes: 30 } }, 'ben');
  assert.equal(ts.rehome('orch', 'other'), 1);
  assert.deepEqual(ts.list('other').map((v) => v.id), [x.id]);
  assert.equal(ts.list('orch').length, 0);
  assert.equal(ts.rehome('nobody', 'orch'), 0);
});

test("w1106: the orchestration worker's timers keep their job: each fire carries its person and requests, one person's per message, kept across a restart", (t) => {
  const { make, sent, busy, advance } = setup(t);
  const LOTH = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const BEN = { userId: 'ben', displayName: 'Ben' };
  let ts = make();
  ts.create('orch', { title: 'w1070 idle check', note: 'Run w1070-idlecheck.ps1.', schedule: { every_minutes: 120 } }, 'lothsahn', { person: LOTH, workIds: ['w1070'] });
  ts.create('orch', { title: 'm5 disk', note: 'df -h on m5.', schedule: { every_minutes: 120 } }, 'ben', { person: BEN, workIds: [] });
  advance(120 * MIN);
  ts.tick();
  assert.equal(sent.length, 1, "one person's job per message");
  assert.deepEqual(sent[0].authority, { person: LOTH, workIds: ['w1070'] });
  assert.match(sent[0].text, /^\[timer t-\w+ "w1070 idle check"\] Run w1070-idlecheck\.ps1\./);
  assert.match(sent[0].text, /in Lothsahn's job for w1070: it carries that job's authority/);
  assert.doesNotMatch(sent[0].text, /m5 disk|carries no one's authority/);
  // Ben's waits for the end of the turn Lothsahn's started, then goes as his own.
  busy.add('orch');
  ts.tick();
  assert.equal(sent.length, 1);
  busy.delete('orch');
  ts.turnEnded('orch');
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].authority, { person: BEN, workIds: [] });
  assert.match(sent[1].text, /"m5 disk"[\s\S]*in Ben's job: it carries/);
  // Kept in the file: a restarted portal fires it as the same job.
  ts.stop();
  advance(130 * MIN);
  ts = make();
  ts.start();
  ts.stop();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].authority, { person: LOTH, workIds: ['w1070'] });
  assert.match(sent[2].text, /1 fire\(s\) missed while FF Factory was down/);
});

test('w11657: a timer set in a read-only job says so on every fire, over a restart, and never shares a message with a full-rights one', (t) => {
  const { make, sent, advance, file } = setup(t);
  const LOTH = { userId: 'lothsahn', displayName: 'Lothsahn' };
  let ts = make();
  ts.create('orch', { title: 'event log', note: 'Read it.', schedule: { every_minutes: 120 } }, 'lothsahn', { person: LOTH, workIds: ['w1'], readOnly: true });
  ts.create('orch', { title: 'install', note: 'Finish it.', schedule: { every_minutes: 120 } }, 'lothsahn', { person: LOTH, workIds: ['w1'] });
  ts.stop();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).timers.map((x: { readOnly?: boolean }) => x.readOnly), [true, undefined]);
  ts = make();
  ts.start();
  advance(120 * MIN);
  ts.tick();
  ts.turnEnded('orch');
  ts.stop();
  assert.deepEqual(sent.map((s) => s.authority), [{ person: LOTH, workIds: ['w1'], readOnly: true }, { person: LOTH, workIds: ['w1'] }]);
});

test('w9197: every_minutes enforces 10080 max and monthly schedule fires on day-of-month with short-month clamping', (t) => {
  const { make, sent, clock } = setup(t);
  const ts = make();
  assert.throws(() => ts.create('orch', { title: 'monthly?', note: 'check', schedule: { every_minutes: 43200 } }, 'lothsahn'), /from 5 to 10080/);
  assert.throws(() => ts.create('orch', { title: 'over', note: 'check', schedule: { every_minutes: 10081 } }, 'lothsahn'), /from 5 to 10080/);
  assert.throws(() => ts.create('orch', { title: 'bad day', note: 'check', schedule: { monthly: { day: 32, time: '09:00' } } }, 'lothsahn'), /1 to 31/);
  assert.throws(() => ts.create('orch', { title: 'bad time', note: 'check', schedule: { monthly: { day: 1, time: '25:00' } } }, 'lothsahn'), /HH:MM/);
  assert.throws(() => ts.create('orch', { title: 'bad tz', note: 'check', schedule: { monthly: { day: 1, time: '09:00' }, tz: 'Mars/Olympus' } }, 'lothsahn'), /IANA/);
  assert.throws(() => ts.create('orch', { title: 'both', note: 'check', schedule: { daily: '09:00', monthly: { day: 1, time: '09:00' } } }, 'lothsahn'), /exactly one of/);

  // nextMonthly: same month if still ahead, next month if passed, clamped on Feb (non-leap 2027 -> Feb 28; leap 2028 -> Feb 29), year rollover.
  assert.equal(new Date(nextMonthly(15, '09:00', 'UTC', Date.parse('2026-10-04T12:00:00Z'))).toISOString(), '2026-10-15T09:00:00.000Z');
  assert.equal(new Date(nextMonthly(1, '09:00', 'UTC', Date.parse('2026-10-04T12:00:00Z'))).toISOString(), '2026-11-01T09:00:00.000Z');
  assert.equal(new Date(nextMonthly(31, '09:00', 'UTC', Date.parse('2027-01-31T10:00:00Z'))).toISOString(), '2027-02-28T09:00:00.000Z');
  assert.equal(new Date(nextMonthly(31, '09:00', 'UTC', Date.parse('2028-01-31T10:00:00Z'))).toISOString(), '2028-02-29T09:00:00.000Z');
  assert.equal(new Date(nextMonthly(1, '09:00', 'UTC', Date.parse('2026-12-14T12:00:00Z'))).toISOString(), '2027-01-01T09:00:00.000Z');

  // Create, fire, reschedule to next month, and scheduleText.
  const m = ts.create('orch', { title: 'Monthly audit', note: 'Run monthly audit.', schedule: { monthly: { day: 15, time: '09:00' }, tz: 'UTC' } }, 'lothsahn');
  assert.equal(scheduleText(m.schedule), 'monthly on day 15 at 09:00 (UTC)');
  assert.equal(m.nextFireAt, '2026-10-15T09:00:00.000Z');
  clock.now = Date.parse('2026-10-15T09:00:00Z');
  ts.tick();
  assert.equal(sent.length, 1);
  assert.equal(ts.list('orch').find((x) => x.id === m.id)!.nextFireAt, '2026-11-15T09:00:00.000Z');
});

test('w9225: close-firing timers of the same orchestrator batch into one turn without altering schedules', (t) => {
  const { make, sent, advance, clock } = setup(t);
  const ts = make();
  // Mirror lothsahn's 4-hourly timers firing 37 min apart (xx:20 and xx:57): within the 45-min batch window.
  const first = ts.create('orch', { title: 'Desync backlog watch', note: 'Check desync backlog.', schedule: { every_minutes: 240 } }, 'lothsahn');
  advance(37 * MIN);
  const second = ts.create('orch', { title: 'Close + unjam requests', note: 'Close finished requests.', schedule: { every_minutes: 240 } }, 'lothsahn');
  // First comes due at T0 + 240 min; second is due at T0 + 277 min (37 min away <= 45 min).
  clock.now = T0 + 240 * MIN;
  ts.tick();
  assert.equal(sent.length, 0, 'first timer holds to batch with sibling 37 min away');
  const waiting = ts.list('orch').find((x) => x.id === first.id)!;
  assert.equal(waiting.pending, 1);
  assert.equal(waiting.batchUntil, new Date(T0 + 277 * MIN).toISOString());
  // Neither timer's schedule is altered: first's next fire is still T0 + 480 min.
  assert.equal(waiting.nextFireAt, new Date(T0 + 480 * MIN).toISOString());
  // When second fires at T0 + 277 min, both deliver in ONE turn carrying both notes.
  clock.now = T0 + 277 * MIN;
  ts.tick();
  assert.equal(sent.length, 1, 'one turn for both timers');
  assert.match(sent[0].text, /\[timer t-\w+ "Desync backlog watch"\] Check desync backlog\./);
  assert.match(sent[0].text, /\[timer t-\w+ "Close \+ unjam requests"\] Close finished requests\./);
  assert.match(sent[0].text, /2 timers batched into this turn/);
  assert.equal(ts.list('orch').find((x) => x.id === first.id)!.nextFireAt, new Date(T0 + 480 * MIN).toISOString(), 'first schedule untouched');
  assert.equal(ts.list('orch').find((x) => x.id === second.id)!.nextFireAt, new Date(T0 + 517 * MIN).toISOString(), 'second schedule untouched');
});

test('w9225: batching respects 25% period cap, never delays sub-hourly/once timers, and flushes if sibling is cancelled or across restart', (t) => {
  const s = setup(t);
  const ts = s.make();
  // 1. Hourly timer (60 min) has maxHold = 15 min: does NOT hold for a sibling 20 min away.
  ts.create('orch', { title: 'Hourly check', note: 'h1', schedule: { every_minutes: 60 } }, 'ben');
  s.advance(20 * MIN);
  ts.create('orch', { title: 'Later check', note: 'h2', schedule: { every_minutes: 240 } }, 'ben');
  s.clock.now = T0 + 60 * MIN;
  ts.tick();
  assert.equal(s.sent.length, 1, 'hourly timer does not wait 20 min (> 15 min cap)');
  assert.match(s.sent[0].text, /"Hourly check"\] h1/);

  // 2. Sub-hourly (15 min) and once timers never wait, while a 4-hourly timer due 20 min before a once timer rides with it.
  const t2 = s.make();
  const base = T0 + 1000 * MIN;
  s.clock.now = base;
  const poll = t2.create('other', { title: 'Fast poll', note: 'poll', schedule: { every_minutes: 15 } }, 'ben');
  t2.create('other', { title: 'One-shot', note: 'one', schedule: { at: new Date(base + 20 * MIN).toISOString() } }, 'ben');
  s.clock.now = base + 15 * MIN;
  t2.tick();
  assert.equal(s.sent.filter((m) => m.id === 'other').length, 1, '15-min poll fires immediately');
  t2.cancel('other', poll.id);
  s.clock.now = base + 20 * MIN;
  t2.tick();
  assert.equal(s.sent.filter((m) => m.id === 'other').length, 2, 'once timer fires on time');

  // 3. Cancelling the awaited sibling flushes the held timer right away; restart preserves held state.
  const t3 = s.make();
  const b3 = T0 + 2000 * MIN;
  s.clock.now = b3;
  const a = t3.create('other', { title: 'Sweep A', note: 'note A', schedule: { every_minutes: 240 } }, 'lothsahn');
  s.advance(25 * MIN);
  const b = t3.create('other', { title: 'Sweep B', note: 'note B', schedule: { every_minutes: 240 } }, 'lothsahn');
  s.clock.now = b3 + 240 * MIN;
  t3.tick();
  assert.equal(s.sent.filter((m) => m.id === 'other').length, 2, 'Sweep A held for Sweep B');
  // Simulate restart while Sweep A is held.
  t3.stop();
  const t3After = s.make();
  t3After.start();
  t3After.stop();
  assert.equal(s.sent.filter((m) => m.id === 'other').length, 2, 'still held after restart before B is due');
  // Cancel Sweep B -> Sweep A flushes immediately, never stuck.
  t3After.cancel('other', b.id);
  assert.equal(s.sent.filter((m) => m.id === 'other').length, 3, 'Sweep A flushed when awaited sibling cancelled');
  assert.match(s.sent.at(-1)!.text, new RegExp(`\\[timer ${a.id} "Sweep A"\\] note A`));
});

test('w9225: ops-worker timers batch only within the same person, never across people; multi-project & multi-person share one path', (t) => {
  // Two projects (Final Factory and Wingman), each with two people (lothsahn and ben), sharing the same Timers class.
  const projA = setup(t);
  const projB = setup(t);
  const ff = projA.make();
  const wm = projB.make();
  const LOTH = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const BEN = { userId: 'ben', displayName: 'Ben' };

  // Project A: lothsahn ('orch') has two 4h timers 30 min apart; ben ('other') has two 4h timers 20 min apart.
  ff.create('orch', { title: 'FF loth 1', note: 'loth check 1', schedule: { every_minutes: 240 } }, 'lothsahn');
  ff.create('other', { title: 'FF ben 1', note: 'ben check 1', schedule: { every_minutes: 240 } }, 'ben');
  projA.advance(20 * MIN);
  ff.create('other', { title: 'FF ben 2', note: 'ben check 2', schedule: { every_minutes: 240 } }, 'ben');
  projA.advance(10 * MIN);
  ff.create('orch', { title: 'FF loth 2', note: 'loth check 2', schedule: { every_minutes: 240 } }, 'lothsahn');

  // Project B: lothsahn ('orch') has two 4h timers 15 min apart; ben ('other') has two ops timers for different people 15 min apart.
  wm.create('orch', { title: 'WM loth 1', note: 'wm 1', schedule: { every_minutes: 240 } }, 'lothsahn');
  wm.create('other', { title: 'Ops loth', note: 'ops l', schedule: { every_minutes: 240 } }, 'lothsahn', { person: LOTH, workIds: ['w1'] });
  projB.advance(15 * MIN);
  wm.create('orch', { title: 'WM loth 2', note: 'wm 2', schedule: { every_minutes: 240 } }, 'lothsahn');
  wm.create('other', { title: 'Ops ben', note: 'ops b', schedule: { every_minutes: 240 } }, 'ben', { person: BEN, workIds: ['w2'] });

  // Advance Project A through T0 + 240, +260, +270.
  projA.clock.now = T0 + 240 * MIN;
  ff.tick();
  assert.equal(projA.sent.length, 0, 'both lothsahn and ben hold in Project A');
  projA.clock.now = T0 + 260 * MIN;
  ff.tick();
  assert.equal(projA.sent.length, 1, 'ben batches at +260 while lothsahn still waits for +270');
  assert.equal(projA.sent[0].id, 'other');
  assert.match(projA.sent[0].text, /FF ben 1[\s\S]*FF ben 2/);
  projA.clock.now = T0 + 270 * MIN;
  ff.tick();
  assert.equal(projA.sent.length, 2, 'lothsahn batches at +270');
  assert.equal(projA.sent[1].id, 'orch');
  assert.match(projA.sent[1].text, /FF loth 1[\s\S]*FF loth 2/);

  // Advance Project B: lothsahn batches at +255, while ops-worker timers for different people do NOT batch.
  projB.clock.now = T0 + 240 * MIN;
  wm.tick();
  assert.equal(projB.sent.filter((m) => m.id === 'orch').length, 0, 'WM lothsahn holds for +255');
  assert.equal(projB.sent.filter((m) => m.id === 'other').length, 1, 'ops-worker Lothsahn timer does NOT wait for Ben timer');
  assert.deepEqual(projB.sent[0].authority, { person: LOTH, workIds: ['w1'] });
  projB.clock.now = T0 + 255 * MIN;
  wm.tick();
  assert.equal(projB.sent.filter((m) => m.id === 'orch').length, 1, 'WM lothsahn delivers batched pair');
  assert.match(projB.sent.find((m) => m.id === 'orch')!.text, /WM loth 1[\s\S]*WM loth 2/);
  assert.equal(projB.sent.filter((m) => m.id === 'other').length, 2, 'ops-worker Ben timer fires separately');
  assert.deepEqual(projB.sent.filter((m) => m.id === 'other')[1].authority, { person: BEN, workIds: ['w2'] });
});

test('w9225: findTimerOverlaps and findOverlapsFor detect same cadence, close fires, and similar topics', (t) => {
  const { make, advance } = setup(t);
  const ts = make();
  const a = ts.create('orch', { title: 'FFBox desync PR scan', note: 'Check FFBox for new desync PRs.', schedule: { every_minutes: 240 } }, 'lothsahn');
  advance(30 * MIN);
  const b = ts.create('orch', { title: 'Desync backlog watch', note: 'Check FFBox desync backlog.', schedule: { every_minutes: 240 } }, 'lothsahn');
  const c = ts.create('orch', { title: 'Daily FFU test audit', note: 'Audit FFU tests.', schedule: { daily: '10:00', tz: 'UTC' } }, 'lothsahn');
  const d = ts.create('orch', { title: 'Daily 6am slowest tests', note: 'Speed up slowest game tests.', schedule: { daily: '10:30', tz: 'UTC' } }, 'lothsahn');
  const list = ts.list('orch');
  const all = findTimerOverlaps(list);
  const ab = all.find((o) => (o.a.id === a.id && o.b.id === b.id) || (o.a.id === b.id && o.b.id === a.id));
  assert.ok(ab, 'detects overlap between two 4-hourly FFBox desync timers');
  assert.ok(ab.reasons.some((r) => /same cadence/.test(r)));
  assert.ok(ab.reasons.some((r) => /next fires 30 min apart/.test(r)));
  assert.ok(ab.reasons.some((r) => /similar topic/.test(r)));
  const cd = all.find((o) => (o.a.id === c.id && o.b.id === d.id) || (o.a.id === d.id && o.b.id === c.id));
  assert.ok(cd, 'detects overlap between two daily timers 30 min apart');
  assert.ok(cd.reasons.some((r) => /daily times 30 min apart/.test(r)));
  // findOverlapsFor returns overlaps for a newly created timer against existing ones.
  const forB = findOverlapsFor(ts.view(b), list);
  assert.ok(forB.some((o) => o.b.id === a.id));
  // Paused/ended timers are excluded.
  ts.cancel('orch', b.id);
  assert.ok(!findTimerOverlaps(ts.list('orch')).some((o) => o.a.id === b.id || o.b.id === b.id));
});
