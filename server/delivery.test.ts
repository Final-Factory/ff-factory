// w11647: a computer keeps a worker's text until the portal has it on its disk (machine/delivery.ts, machine/agentHost.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Delivery } from '../machine/delivery.ts';
import { HostedSession, hostFiles, type HostDeps } from '../machine/agentHost.ts';
import { OUTBOX_MAX, trimOutbox, unsentBytes } from '../machine/hostWatch.ts';
import { WriteLane } from './writeLane.ts';
import { launchDetached, useSpawnThread } from './spawnThread.ts';
import type { FromDaemon } from './machineProtocol.ts';
import { tmpDir } from './testTmp.ts';

const text = (n: number) => `{"type":"event","sessionId":"s","n":${n}}`;

test('w11647: lines a dead link may have lost go again, in order, before what waits; confirmed ones do not', async () => {
  const marks: number[] = [];
  const d = new Delivery((n) => marks.push(n));
  const say = (m: string) => (d.made(m), d.wrote(m));
  d.welcomed(true);
  for (const n of [1, 2, 3]) say(text(n));
  say('{"type":"stats"}');
  assert.equal(d.taken, 3, 'only transcript lines count');
  d.ask();
  assert.deepEqual(marks, [3]);
  d.confirm(1);
  const second = d.wait(2, 's', 5000);
  const never = d.wait(3, 's', 20);
  assert.deepEqual(d.linkDown(), [text(2), text(3)]);
  d.confirm(3); // late, from the link that died: nothing is sent on this one
  assert.equal(d.confirmed, 1);
  assert.equal(await never, false);
  for (const n of [2, 3]) d.wrote(text(n));
  assert.equal(d.confirmed, 1, 'nothing counts before the welcome says how');
  d.welcomed(true);
  d.confirm(3);
  assert.equal(await second, true);
  assert.equal(d.waiting, false);
});

test('w11647: with a portal that answers no marks a line counts once sent, as before', () => {
  const d = new Delivery(() => assert.fail('no mark is sent'));
  d.made(text(1));
  d.wrote(text(1));
  d.welcomed(false);
  assert.equal(d.confirmed, 1);
  d.made(text(2));
  d.wrote(text(2));
  assert.equal(d.confirmed, 2);
  assert.deepEqual(d.linkDown(), []);
});

const line = (seq: number) => JSON.stringify({ op: 'event', event: { seq, at: '2025-01-01T00:00:00.000Z', kind: 'assistant', text: `answer ${seq}` } }) + '\n';

/** The hosts folder in a temp folder of its own: `unsent-text` goes beside it. */
function hostsDir(name: string, t: Parameters<typeof tmpDir>[1]) {
  const root = path.join(tmpDir(name, t), 'hosts');
  fs.mkdirSync(root);
  return root;
}

/** A daemon's hosted session whose link is up (the portal confirms when `confirm` is called) or down. */
function hosted(root: string, id = 's1', more: Partial<HostDeps> = {}, seq = 0) {
  const sent: FromDaemon[] = [];
  const logs: string[] = [];
  let up = false;
  const d = new Delivery((n) => up && d.confirm(n));
  const deps = {
    root,
    delivery: d,
    out: (m: FromDaemon) => {
      sent.push(m);
      const data = JSON.stringify(m);
      d.made(data);
      d.wrote(data);
    },
    events: new EventEmitter(),
    handlers: () => ({}),
    spec: () => ({ cwd: root, env: {}, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: root, protectedPaths: [], gameRepos: [] } }),
    editorUp: () => undefined,
    changed: () => undefined,
    log: (l: string) => logs.push(l),
    launch: () => 2 ** 30, // no such process
    procs: { alive: () => false },
    ...more,
  } as unknown as HostDeps;
  const s = new HostedSession({ id, title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 } as never, seq, deps);
  const seqs = () => sent.flatMap((m) => (m.type === 'event' ? [m.event.seq] : []));
  const link = (on: boolean) => {
    up = on;
    if (on) d.welcomed(true);
  };
  return { s, d, sent, logs, seqs, link, f: hostFiles(path.join(root, id)) };
}

const until = async (what: string, cond: () => boolean) => {
  for (let i = 0; i < 400 && !cond(); i++) await sleep(25);
  assert.ok(cond(), what);
};

test('w11647: an ended session keeps its folder until the portal has its text, the last words written as it closed included', { timeout: 60_000 }, async (t) => {
  const h = hosted(hostsDir('ffsb-w11647-end-', t));
  h.s.send('hello', 'orchestrator');
  await h.s.flushed();
  fs.appendFileSync(h.f.out, line(1));
  await until('the first line is read', () => h.seqs().length === 1);
  const end = h.s.endNow('test');
  fs.appendFileSync(h.f.out, line(2));
  await end;
  await h.s.settled();
  assert.deepEqual(h.seqs(), [1, 2]);
  assert.ok(fs.existsSync(h.f.out), 'the link is down: the folder stays');
  assert.ok(unsentBytes(h.f.dir) > 0, 'and the host watch leaves it too');
  h.link(true);
  await until('the folder goes once the portal has it all', () => !fs.existsSync(h.f.dir));
});

test('w11647: with the link up an ended session leaves no folder', { timeout: 60_000 }, async (t) => {
  const h = hosted(hostsDir('ffsb-w11647-up-', t));
  h.link(true);
  h.s.send('hello', 'orchestrator');
  await h.s.flushed();
  fs.appendFileSync(h.f.out, line(1) + line(2));
  await until('read', () => h.seqs().length === 2);
  await h.s.endNow('test');
  await h.s.settled();
  assert.equal(fs.existsSync(h.f.dir), false);
});

test('w11647: a daemon that dies with lines unconfirmed: the next one sends the text again, and nothing else of that stretch', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-adopt-', t);
  const f = hostFiles(path.join(root, 's1'));
  fs.mkdirSync(f.dir);
  const signal = JSON.stringify({ op: 'signal', name: 'turnEnd', args: ['x'] }) + '\n';
  const pad = (n: number) => String(n).padStart(16, '0');
  fs.writeFileSync(f.out, line(1) + line(2) + signal + line(3));
  fs.writeFileSync(f.offset, pad((line(1) + line(2) + signal).length)); // handed over up to here
  fs.writeFileSync(f.delivered, pad(line(1).length)); // on the portal's disk up to here
  assert.equal(unsentBytes(f.dir), (line(2) + signal + line(3)).length);
  const h = hosted(root);
  assert.equal(h.s.adopt(), false, 'its host is gone');
  assert.deepEqual(h.seqs(), [2, 3]);
  assert.equal(h.sent.filter((m) => m.type === 'signal').length, 0, 'the turn end went before');
  await h.s.settled();
  assert.ok(fs.existsSync(f.out), 'kept while the portal is away');
  assert.equal(Number(fs.readFileSync(f.offset, 'utf8')), fs.statSync(f.out).size, 'the read offset never goes back');
  h.link(true);
  await until('gone once confirmed', () => !fs.existsSync(f.dir));
});

const pad16 = (n: number) => String(n).padStart(16, '0');
/** A folder a daemon before this one left: `read` bytes handed over, `there` of them confirmed. */
function left(root: string, text: string, read: number, there: number) {
  const f = hostFiles(path.join(root, 's1'));
  fs.mkdirSync(f.dir);
  fs.writeFileSync(f.out, text);
  fs.writeFileSync(f.offset, pad16(read));
  fs.writeFileSync(f.delivered, pad16(there));
  return f;
}

test('w11647: at a daemon start the portal has not said whose a worker is: the text goes, and the folder once it has said so', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-start-', t);
  const text = line(1) + line(2);
  const f = left(root, text, text.length, line(1).length);
  let strange: string | undefined = 'not said yet';
  const h = hosted(root, 's1', { stranger: () => strange });
  h.s.adopt();
  await h.s.settled();
  assert.deepEqual(h.seqs(), [2]);
  assert.ok(fs.existsSync(f.dir));
  strange = undefined;
  h.link(true);
  await until('gone', () => !fs.existsSync(f.dir));
});

test('w11647: text a portal could not store keeps the folder, whatever else is confirmed, and so does another portal', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-refused-', t);
  const f = left(root, line(1), 0, 0);
  const h = hosted(root);
  h.d.welcomed(true);
  h.s.adopt();
  h.d.confirm(1, ['s1']);
  await h.s.settled();
  assert.ok(fs.existsSync(f.dir));
  assert.ok(unsentBytes(f.dir) > 0, 'the host watch and the next daemon know too');
  h.d.confirm(1);
  await until('its disk took it after all', () => !fs.existsSync(f.dir));

  const d = new Delivery(() => undefined);
  d.welcomed(true);
  d.made(text(1));
  d.wrote(text(1));
  d.confirm(1, ['s']);
  d.linkDown();
  d.welcomed(true);
  d.confirm(1);
  assert.equal(d.refused('s'), true, 'the portal may have lost it with a restart: only sending it again can tell');
  assert.equal(await d.wait(1, 's', 10), false);

  const other = hostsDir('ffsb-w11647-other-', t);
  const g = left(other, line(1), 0, 0);
  let strange: string | undefined;
  const o = hosted(other, 's1', { stranger: () => strange });
  o.s.adopt();
  await o.s.settled();
  strange = 'this portal does not know it';
  o.link(true);
  await sleep(200);
  assert.ok(fs.existsSync(g.dir));
});

test('w11647: a late confirmation never removes the folder of a newer start of the session', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-newer-', t);
  const f = left(root, line(1), 0, 0);
  let replaced = false;
  const h = hosted(root, 's1', { replaced: () => replaced });
  h.s.adopt();
  await h.s.settled();
  replaced = true;
  h.link(true);
  await sleep(200);
  assert.ok(fs.existsSync(f.dir));
});

test('w11647: a last line cut short keeps its folder, also when the confirmation is late, and its end is told once', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-torn-', t);
  const f = left(root, line(1) + '{"op":"event","ev', 0, 0);
  const h = hosted(root);
  h.s.adopt();
  await h.s.settled();
  h.link(true);
  await until('looked at again', () => fs.existsSync(f.endTold));
  await h.s.settled();
  assert.ok(fs.existsSync(f.out));
  const next = hosted(root);
  next.link(true);
  next.s.adopt();
  await next.s.settled();
  assert.equal(next.sent.filter((m) => m.type === 'session').length, 0);
  assert.ok(fs.existsSync(f.out));
});

test('w11647: what an ended host wrote unread: its text goes, the new host numbers on after it, and no tool call of it runs at the next start', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-unread-', t);
  const starts: number[] = [];
  let rpcs = 0;
  const more = { launch: (_: string, start: { seq: number }) => (starts.push(start.seq), 2 ** 30), handlers: () => ({ save_work: async () => (rpcs++, 'ok') }) } as unknown as Partial<HostDeps>;
  const h = hosted(root, 's1', more);
  h.s.send('hello', 'orchestrator');
  await h.s.flushed();
  fs.appendFileSync(h.f.out, line(1) + line(2) + JSON.stringify({ op: 'rpc', id: 'r1', method: 'save_work', args: {} }) + '\n');
  await h.s.endNow('paused');
  await h.s.settled();
  assert.equal(Number(fs.readFileSync(h.f.offset, 'utf8')), fs.statSync(h.f.out).size);
  const next = hosted(root, 's1', more);
  next.s.adopt();
  await next.s.settled();
  assert.deepEqual(next.seqs(), [1, 2]);
  const ran = rpcs;
  next.s.send('again', 'orchestrator');
  await until('started', () => starts.length === 2);
  assert.equal(starts[1], 2);
  assert.ok(ran <= 1, 'at most where it was first read');
  next.s.detach();
});

test('w11647: a long outage: no text goes, other messages stay up to their own limit, and a very long queue is no error', () => {
  const box: string[] = [];
  for (let i = 0; i < 130_000; i++) box.push(text(i));
  for (let i = 0; i < OUTBOX_MAX + 6_000; i++) {
    box.push(`{"type":"signal","n":${i}}`);
    trimOutbox(box);
  }
  assert.equal(box.filter((m) => m.startsWith('{"type":"event"')).length, 130_000);
  const signals = box.filter((m) => m.includes('"signal"'));
  assert.ok(signals.length >= OUTBOX_MAX && signals.length <= OUTBOX_MAX + 2_000, `${signals.length} signals`);
  assert.equal(signals.at(-1), `{"type":"signal","n":${OUTBOX_MAX + 5_999}}`, 'the oldest went');
});

test('w11647: a refused line taken into a rewrite is not on disk yet', { timeout: 60_000 }, async (t) => {
  const dir = tmpDir('ffsb-w11647-lane-', t);
  const lane = new WriteLane();
  lane.offLoop();
  const f = path.join(dir, 's.jsonl');
  fs.mkdirSync(path.join(f, 'x'), { recursive: true }); // a folder in its place: refused, and tried again
  lane.appendLines(f, '{"seq":1}\n').catch(() => undefined);
  lane.appendLines(f, '{"seq":2}\n').catch(() => undefined);
  const q = (lane as unknown as { queue: { tries?: number }[] }).queue;
  await until('refused once', () => !!q[0]?.tries);
  const saved = lane.saved(f);
  lane.rewrite(f, '{"seq":1}\n{"seq":2,"x":1}\n').catch(() => undefined);
  assert.equal(await saved, false);
  fs.rmSync(f, { recursive: true });
  await until('taken', () => !lane.busy(f));
  assert.equal(await lane.saved(f), true);
});

test('w11647: a new message puts text the portal could not store aside, and it goes once the portal has it', { timeout: 60_000 }, async (t) => {
  const top = tmpDir('ffsb-w11647-aside-', t);
  const root = path.join(top, 'hosts');
  const aside = path.join(top, 'unsent-text');
  fs.mkdirSync(root);
  const f = left(root, line(1) + line(2), 0, 0);
  const h = hosted(root);
  h.d.welcomed(true);
  h.s.adopt();
  h.d.confirm(2, ['s1']);
  await h.s.settled();
  h.s.send('go on', 'system');
  await h.s.flushed();
  const kept = fs.readdirSync(aside);
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(aside, kept[0]), 'utf8'), line(1) + line(2));
  assert.ok(!fs.existsSync(f.out) || !fs.readFileSync(f.out, 'utf8').includes('answer'), 'the new host starts with a fresh folder');
  h.d.confirm(2);
  await until('the portal has it now', () => fs.readdirSync(aside).length === 0);
  h.s.detach();
});

test('w11647: nothing is put aside when the portal has it all', { timeout: 60_000 }, async (t) => {
  const top = tmpDir('ffsb-w11647-noaside-', t);
  const root = path.join(top, 'hosts');
  fs.mkdirSync(root);
  left(root, line(1), 0, 0);
  const h = hosted(root);
  h.link(true);
  h.s.adopt();
  await h.s.settled();
  h.s.send('go on', 'system');
  await h.s.flushed();
  assert.equal(fs.existsSync(path.join(top, 'unsent-text')), false);
  h.s.detach();
});

test('w11647: the spawn thread puts the text aside too, before it clears the folder', { timeout: 60_000 }, async (t) => {
  const top = tmpDir('ffsb-w11647-thread-', t);
  const dir = path.join(top, 'hosts', 's1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'out.jsonl'), line(1));
  const to = path.join(top, 'unsent-text', 's1.jsonl');
  const start = () =>
    launchDetached({ cmd: process.execPath, args: ['-e', ''], cwd: top, env: { ...process.env } as Record<string, string>, log: path.join(dir, 'host.log'), input: '', noPid: 'no pid', setup: { keep: { from: path.join(dir, 'out.jsonl'), to }, cleanDir: dir } });
  useSpawnThread(true);
  t.after(() => useSpawnThread(false));
  assert.ok((await start()) > 0);
  assert.equal(fs.readFileSync(to, 'utf8'), line(1));
  assert.equal(fs.existsSync(path.join(dir, 'out.jsonl')), false);
  assert.ok((await start()) > 0, 'none to put aside is no error');
});

const asideOf = (root: string) => path.join(path.dirname(root), 'unsent-text');
const asideText = (root: string) => (fs.existsSync(asideOf(root)) ? fs.readdirSync(asideOf(root)).map((f) => fs.readFileSync(path.join(asideOf(root), f), 'utf8')) : []);

test('w11647: after a daemon start a message before the portal answered puts the text aside too, and it stays when the portal then loses it', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-early-', t);
  left(root, line(1) + line(2), 0, 0);
  const h = hosted(root);
  h.s.adopt();
  await h.s.settled();
  h.d.welcomed(true);
  // as machine/daemon.ts does for a host found gone: the message makes another object
  const again = hosted(root, 's1', { delivery: h.d });
  again.s.send('go on', 'system');
  await again.s.flushed();
  assert.deepEqual(asideText(root), [line(1) + line(2)]);
  h.d.confirm(2, ['s1']);
  h.d.linkDown();
  h.d.welcomed(true);
  h.d.confirm(2);
  await sleep(100);
  assert.deepEqual(asideText(root), [line(1) + line(2)], 'nothing else has these lines');
  again.s.detach();
});

test('w11647: text that cannot be put aside stays in its folder at every try', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-stuck-', t);
  const f = left(root, line(1) + line(2), 0, 0);
  fs.writeFileSync(asideOf(root), 'a file where the folder goes');
  const h = hosted(root);
  h.s.adopt();
  await h.s.settled();
  h.d.welcomed(true);
  for (let i = 0; i < 3; i++) {
    try {
      h.s.send('go on', 'system');
      await h.s.flushed();
    } catch {
      // a start on the calling thread throws
    }
    assert.equal(fs.readFileSync(f.out, 'utf8'), line(1) + line(2), `try ${i + 1}`);
  }
  h.s.detach();
});

test('w11647: lost text is put aside once, and later text of the session is judged by itself', async () => {
  const d = new Delivery(() => undefined);
  d.welcomed(true);
  d.made(text(1));
  d.wrote(text(1));
  d.note('s', 1);
  const waits = d.wait(1, 's');
  d.confirm(1, ['s']);
  d.linkDown();
  assert.equal(await waits, false, 'a file that waits for it is never removed');
  assert.equal(d.isLost('s'), true);
  d.setAside('s');
  assert.equal(d.refused('s'), false);
});

test('w11647: the object a newer start replaced never writes its old position into the new folder', { timeout: 60_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-late-', t);
  const f = left(root, line(1) + line(2), 0, 0);
  let newer = false;
  const h = hosted(root, 's1', { replaced: () => newer });
  h.s.adopt();
  await sleep(100);
  h.d.welcomed(true);
  newer = true;
  const again = hosted(root, 's1', { delivery: h.d, procs: { alive: () => true, end: async () => undefined } as never }, 2);
  again.s.send('go on', 'system');
  await again.s.flushed();
  h.d.confirm(h.d.taken); // the portal has the old text now
  await sleep(300);
  assert.equal(Number(fs.readFileSync(f.delivered, 'utf8')), 0, 'nothing of the new run is confirmed');
  again.s.detach();
  h.s.detach();
});

test('w11647: started by the spawn thread, lost text is put aside once', { timeout: 60_000, skip: process.platform === 'win32' && 'needs a program that takes any arguments' }, async (t) => {
  const root = hostsDir('ffsb-w11647-once-', t);
  left(root, line(1) + line(2), 0, 0);
  const exec = process.execPath;
  useSpawnThread(true);
  process.execPath = fs.existsSync('/usr/bin/true') ? '/usr/bin/true' : '/bin/true';
  t.after(() => {
    process.execPath = exec;
    useSpawnThread(false);
  });
  const h = hosted(root, 's1', { launch: undefined });
  h.s.adopt();
  await sleep(100);
  h.d.welcomed(true);
  h.d.confirm(h.d.taken, ['s1']);
  h.d.linkDown(); // refused, and the link that could send it again is gone: lost
  assert.equal(h.d.isLost('s1'), true);
  h.s.send('go on', 'system');
  await h.s.flushed();
  await until('it is put aside', () => !h.d.isLost('s1'));
  assert.deepEqual(asideText(root), [line(1) + line(2)]);
  h.s.detach();
});

test('w11647: a replaced object stops saving how far its signals went', { timeout: 20_000 }, async (t) => {
  const root = hostsDir('ffsb-w11647-signal-', t);
  const f = left(root, line(1), 0, 0);
  const h = hosted(root, 's1', { replaced: () => true });
  const s = h.s as unknown as { signalledAt: number; saveSignalled(): void; signalWrite?: Promise<void> };
  s.signalledAt = 5;
  s.saveSignalled();
  await until('it gives up', () => !s.signalWrite);
  assert.equal(fs.existsSync(f.signalled) ? fs.readFileSync(f.signalled, 'utf8') : '', '');
});
