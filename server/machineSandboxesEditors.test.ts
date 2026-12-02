import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { BenchTicket } from '../machine/benchQueue.ts';
import { EDITOR_TICKET_RETRY_MS } from '../machine/sandboxes.ts';
import { run } from './proc.ts';
import { until, repos, pool, ready, clockSkew, fakeTicket } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests (docs/machines.md): editor starts: bench tickets, Unity slots, a booting editor, an editor closed for a timed run, a queued start.
 * One of the server/machineSandboxes*.test.ts files split out of machineSandboxes.test.ts (w5826). w7767 split four files
 * more out of this one (WaitLoop, Handover, Worktree, DiskGuard): it took 206 s on a slow-disk Windows runner, past the
 * shard's 180 s cap. Helpers in machineSandboxesTestKit.ts.
 */

test('w1615, w1860: an editor start takes a shared bench ticket after its slot: queued while a timed run holds the lock, started at its turn, the ticket held while the editor runs and taken again when it is lost; a stop cancels a queued start', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const tickets: ReturnType<typeof fakeTicket>[] = [];
  const { p, events, running } = pool(r, { settings: { maxUnity: 2 }, bootTicket: () => {
    const k = fakeTicket();
    tickets.push(k);
    return { ticket: k as unknown as BenchTicket };
  } });
  t.after(() => tickets.forEach((k) => k.release())); // a failed assertion must not leave a queued start waiting forever
  for (const id of ['a', 'b']) await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  await ready(p, 'b');
  // A timed run holds the lock: the start answers at once that it is queued, and no editor runs.
  const said = await p.unity('a', 'start');
  assert.match(said, /^Queued \(w1615\): .*place 2, waiting for t00000001 exclusive probe A round 2.*starts by itself at its turn/);
  assert.equal(running.size, 0, 'nothing starts beside the timed run');
  await p.tick();
  assert.equal(p.list().find((s) => s.id === 'a')!.unity.state, 'starting', 'a look keeps it queued, not stopped');
  assert.match(p.list().find((s) => s.id === 'a')!.unity.detail ?? '', /^queued in the bench queue: /);
  assert.match(await p.unity('a', 'start'), /Already queued in the bench queue/, 'a second start does not queue twice');
  assert.equal(tickets.length, 1);
  // Its turn: the pool starts the editor itself and tells the worker.
  tickets[0].kind = 'granted';
  await until('a started at its turn', () => running.size === 1);
  await until('the event', () => events.some((e) => /sandbox a: its queued editor start ran at its turn in the bench queue/.test(e.text)));
  assert.equal(tickets[0].released, 0, 'held while the editor loads');
  await p.tick();
  assert.equal(p.list().find((s) => s.id === 'a')!.unity.state, 'running');
  assert.equal(tickets[0].released, 0, 'w1860: held while the editor runs, not only while it boots');
  // w1860: its ticket revoked at the shared group's limit: the running editor takes a new one (after EDITOR_TICKET_RETRY_MS).
  tickets[0].kind = 'failed';
  await p.tick();
  assert.equal(tickets[0].released, 1);
  assert.equal(tickets.length, 1, 'not at once');
  clockSkew.ms += EDITOR_TICKET_RETRY_MS;
  t.after(() => (clockSkew.ms = 0));
  await p.tick();
  assert.equal(tickets.length, 2, 'a new ticket for the running editor');
  assert.equal(running.size, 1, 'the editor ran on meanwhile');
  // A start that is granted at once runs at once; a stop of a queued start cancels it and lets its ticket go.
  const b = p.unity('b', 'start');
  tickets.length = 1;
  assert.match(await b, /^Queued/);
  assert.match(await p.unity('b', 'stop'), /Its queued start is cancelled \(w1615\)/);
  assert.equal(tickets[1].released, 1);
  tickets[1].kind = 'granted';
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(running.has(path.join(r.sbRoot, 'b')), false, 'a cancelled start never runs');
});

test('w1829: a booting editor shows starting until its own bridge writes its status; one left by the editor before it does not count, and an editor running before the daemon is up at its first look', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const tickets: ReturnType<typeof fakeTicket>[] = [];
  /** When each project's bridge last wrote its status file (bridgeUpSince's mtime). */
  const status = new Map<string, number>();
  const { p, running } = pool(r, {
    settings: { maxUnity: 2 },
    bootTicket: () => {
      const k = fakeTicket();
      k.kind = 'granted';
      tickets.push(k);
      return { ticket: k as unknown as BenchTicket };
    },
    bridge: (project, since, run) => run.has(project) && (since === undefined || (status.get(project) ?? -Infinity) >= since),
  });
  t.after(() => tickets.forEach((k) => k.release()));
  for (const id of ['a', 'b']) await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  await ready(p, 'b');
  const pa = path.join(r.sbRoot, 'a');
  const pb = path.join(r.sbRoot, 'b');
  const state = (id: string) => p.list().find((s) => s.id === id)!.unity.state;
  // b's editor already ran when this daemon started, its status written a minute ago: up at the first look.
  running.add(pb);
  status.set(pb, Date.now() - 60_000);
  // a's last editor left its status a minute ago; a new one is launched now (BEAST slot5, 2026-10-23).
  status.set(pa, Date.now() - 60_000);
  assert.match(await p.unity('a', 'start'), /Started/);
  assert.equal(running.has(pa), true);
  await p.tick();
  assert.equal(state('b'), 'running', 'an editor that ran before the daemon');
  assert.equal(state('a'), 'starting', 'its first import still runs');
  assert.equal(tickets[0].released, 0, 'the boot keeps its ticket: no timed run starts beside the import');
  // Its own bridge comes up and writes its status.
  status.set(pa, Date.now());
  await p.tick();
  assert.equal(state('a'), 'running');
  assert.equal(tickets[0].released, 0, 'a running editor keeps its ticket (w1860)');
});

test('w1829: an editor closed for a timed run is marked before its quit, says why, keeps its mark across a daemon restart, starts again through the bench queue when the turn ends and stays marked until it runs, and its worker hears it once', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const tickets: ReturnType<typeof fakeTicket>[] = [];
  const bootTicket = () => {
    const k = fakeTicket();
    k.kind = 'granted';
    tickets.push(k);
    return { ticket: k as unknown as BenchTicket };
  };
  const { p, running } = pool(r, { bootTicket });
  t.after(() => tickets.forEach((k) => k.release()));
  await p.create({ id: 'a', branch: 'sandbox/a', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  await p.unity('a', 'start');
  await p.tick();
  assert.equal(p.list()[0].unity.state, 'running');
  const by = 'a timed run on lothdesktop/slot3 (w1785)';
  // The close itself is the editor's own save and quit (machine/liveIdle.ts); here it quits the stand-in. The mark is in
  // sandboxes.json before the quit is sent: a daemon restart in the middle of it still reopens the editor.
  const res = await p.benchClose('a', by, 't00000042', `closed for ${by}; reopens when it ends (by 10:00Z at the latest)`, async () => {
    assert.deepEqual(pool(r, { bootTicket }).p.benchClosedList().map((c) => [c.id, c.ticket]), [['a', 't00000042']], 'marked before the quit');
    running.clear();
    return { closed: true, saved: ['Assets/Scenes/Look.unity'], text: 'closed (saved Assets/Scenes/Look.unity and the assets first)' };
  });
  assert.equal(res.closed, true);
  assert.deepEqual(p.benchClosedList().map((c) => c.id), ['a']);
  await p.tick();
  const sb = p.list()[0];
  assert.equal(sb.unity.state, 'stopped');
  assert.match(sb.unity.detail ?? '', /^closed for a timed run on lothdesktop\/slot3 \(w1785\); reopens when it ends/, 'the panel and list_sandboxes say why, after a look too');
  // A daemon restart: the mark is in sandboxes.json, so the restarted daemon reopens it when no turn keeps it closed.
  const again = pool(r, { bootTicket });
  assert.deepEqual(again.p.benchClosedList().map((c) => c.id), ['a']);
  const said = await again.p.benchReopen('a');
  assert.match(said, /Started \(fake\)/);
  assert.equal(again.running.size, 1, 'started again');
  assert.equal(tickets.length, 2, 'through a shared bench ticket, like any start');
  assert.ok(again.p.benchClosedList()[0]?.reopenAt, 'still marked until a look sees it run (a start not made is asked for again)');
  await again.p.tick();
  assert.deepEqual(again.p.benchClosedList(), [], 'running again: the mark goes');
  const note = again.p.takeBenchNote('a');
  assert.match(note ?? '', /^\[bench turn\] Your sandbox's Unity editor was closed at \d\d:\d\dZ for a timed run on lothdesktop\/slot3 \(w1785\).* It saved Assets\/Scenes\/Look\.unity first\. Its assets were saved too: check git status/);
  assert.equal(again.p.takeBenchNote('a'), undefined, 'once');
  assert.match(await again.p.benchReopen('a'), /^not closed$/);
  // A close skipped (compiling) leaves no mark; one that took the quit and still runs keeps it, its pid with it.
  await again.p.benchClose('a', by, 't00000043', 'x', async () => ({ closed: false, saved: [], text: 'skipped: it is compiling or importing' }));
  assert.deepEqual(again.p.benchClosedList(), []);
  await again.p.benchClose('a', by, 't00000043', 'x', async () => ({ closed: false, quitting: true, saved: [], text: 'skipped: asked to quit (...), it still runs after 180 s; left running, never killed' }));
  await again.p.tick();
  assert.deepEqual(again.p.benchClosedList().map((c) => c.id), ['a'], 'it may yet go: the turn reopens it then');
  // A stop asked for is the last word: the turn does not start it again after it.
  await again.p.unity('a', 'stop');
  assert.deepEqual(again.p.benchClosedList(), []);
  // w2116: a dialog held the quit up, so the close backed the scenes up and force-stopped the editor: unlike a stop asked
  // for, its mark stays and the turn's end starts it again.
  await again.p.unity('a', 'start');
  await again.p.tick();
  const forced = await again.p.benchClose('a', by, 't00000044', 'x', async () => {
    await again.p.benchForceStop('a');
    return { closed: true, forced: true, saved: [], text: 'closed by force: the dialog "Save Scene [&Save / Cancel]" held it 32 s; backed up ...' };
  });
  assert.equal(forced.closed, true);
  assert.equal(again.running.size, 0, 'force-stopped');
  await again.p.tick();
  assert.deepEqual(again.p.benchClosedList().map((c) => [c.id, c.ticket]), [['a', 't00000044']], 'the turn reopens it');
});

test('w1962: a queued editor start holds its slot while it waits, so another start is refused meanwhile, and it starts at its turn', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const tickets: ReturnType<typeof fakeTicket>[] = [];
  let queue = true;
  const { p, events, running } = pool(r, { settings: { maxUnity: 1 }, bootTicket: () => {
    const k = fakeTicket();
    if (!queue) k.kind = 'granted';
    tickets.push(k);
    return { ticket: k as unknown as BenchTicket };
  } });
  t.after(() => tickets.forEach((k) => k.release())); // a failed assertion must not leave a queued start waiting forever
  for (const id of ['a', 'b']) await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  await ready(p, 'b');
  assert.match(await p.unity('a', 'start'), /^Queued/);
  queue = false;
  await assert.rejects(p.unity('b', 'start'), /already 1 sandbox editors running or starting on this machine \(a; max_unity 1\)/, "a's queued start holds the slot");
  tickets[0].kind = 'granted';
  await until('a started at its turn', () => events.some((e) => /sandbox a: its queued editor start ran at its turn in the bench queue/.test(e.text)));
  assert.equal(running.size, 1);
  assert.equal(tickets[0].released, 0, 'the granted ticket is kept while the editor runs');
  assert.ok(!events.some((e) => /was not made at its turn/.test(e.text)));
});
