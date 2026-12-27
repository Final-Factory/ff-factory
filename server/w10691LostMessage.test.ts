// w10691: on 2026-12-23 worker 8de32fbb's check-in fired, was handed to beast, and its new agent host was ended before it took
// it. The portal had taken the check-in out of wakes.json and the send queue by then, and a deploy minutes later forgot the
// rest: nothing resumed the worker. A message handed to a machine is kept until the worker's transcript shows it.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import type { ImageInput, MachineSandbox, SessionInfo } from '../shared/types.ts';
import type { Config } from './config.ts';
import { HOST_DIED_RESUME_MS, MachineManager } from './machines.ts';
import { FakeAgent, PROBES } from './machineSandboxesTestKit.ts';
import { SessionManager, type SessionSink } from './sessions.ts';
import { Store } from './store.ts';
import { tmpDir } from './testTmp.ts';

const WAKE = '[wake_me] Time is up. Your note: look at the test run';

async function until(what: string, ok: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** How the next sends end before the agent takes them: dead hosts, refusals, or nothing at all. */
type Loss = 'dies' | 'dies, never live' | 'silent' | { refused: string };
const losses: Loss[] = [];

class LosingAgent extends FakeAgent {
  send(text: string, from: 'human' | 'orchestrator' | 'system' = 'human', uuid = 'u', images: ImageInput[] = []) {
    const loss = losses.shift();
    if (!loss) return super.send(text, from, uuid, images);
    if (typeof loss === 'object') throw new Error(loss.refused);
    const me = this as unknown as { sink: SessionSink; events: EventEmitter };
    if (loss === 'silent') return uuid;
    if (loss === 'dies') {
      this.live = true;
      this.info.status = 'running';
      me.sink.putSession(this.info);
    }
    this.live = false;
    Object.assign(this.info, { status: 'stopped', statusDetail: 'its agent host stopped unexpectedly' });
    me.sink.putSession(this.info);
    me.events.emit('ended', this);
    return uuid;
  }
}

async function setup(t: TestContext) {
  const tmp = tmpDir('ffsb-w10691-');
  const cfg = { dataDir: tmp, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const dir = path.join(tmp, 'agents', 'sb');
  losses.length = 0;
  HOST_DIED_RESUME_MS.value = 30;
  let mm!: MachineManager;
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => mm.upgrade(req, socket, head, '127.0.0.1'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const portalUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const notes: string[] = [];
  const lost: string[] = [];
  /** A portal process over the same data folder: a second call is its restart. */
  const portal = () => {
    const store = new Store(tmp);
    const sessions = new SessionManager(cfg, store);
    mm = new MachineManager(cfg, store, sessions);
    mm.hooks = {
      specFor: () => ({ cwd: dir, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: dir, protectedPaths: [], gameRepos: [] } }),
      handlersFor: () => ({}),
    };
    mm.workerNote = (_sid, text) => notes.push(text);
    mm.sendLost = (_sid, text) => lost.push(text);
    sessions.restore(() => undefined, (info) => mm.restore(info));
    return { store, sessions, mm };
  };
  const p = portal();
  const sb = { id: 'sb', branch: 'sandbox/sb', base: 'origin/develop', path: dir, purpose: 'unused', status: 'ready', createdAt: '', unity: { state: 'stopped' }, sessionIds: [] } as unknown as MachineSandbox;
  const { token } = p.mm.register({ id: 'mx', host: 'mx', purpose: 'unused', status: 'ready', repoPath: tmp, home: tmp, portalUrl, sandboxes: [sb] } as Parameters<MachineManager['register']>[0]);
  const daemon = new Daemon({ portalUrl, id: 'mx', token, repoPath: tmp, appDir: tmp, claude: 'definitely-not-a-claude-binary', maxEventsFile: path.join(tmp, 'max-events.jsonl') } as ConstructorParameters<typeof Daemon>[0], (i, s, o, e) => new LosingAgent(i, s, o, e), PROBES);
  daemon.start();
  const online = () => until('online', () => mm.isOnline('mx') && mm.protocolOf('mx') !== undefined);
  await online();
  const s = p.mm.createSession('mx', { kind: 'worker', sandbox: 'sb', title: 'w', permissionMode: 'default' } as Parameters<MachineManager['createSession']>[1]);
  p.sessions.send(s.info.id, 'first');
  await until('its first turn', () => s.info.status === 'idle');
  t.after(async () => {
    HOST_DIED_RESUME_MS.value = 3000;
    daemon.shutdown();
    await until('disconnect', () => !mm.isOnline('mx')).catch(() => undefined);
    server.close();
    server.closeAllConnections();
    p.store.flush();
    await p.store.saved();
    // The folder goes when this process exits (tmpDir): the portal still writes state.json or gh-app/tokens.json here for a
    // moment, and a removal now met that write (ENOTEMPTY in CI, w11685).
  });
  /** Its process ended between turns, as a restart for new code ends it. */
  const stopped = async (info: SessionInfo = s.info) => {
    (daemon as unknown as { entries: Map<string, { s: FakeAgent }> }).entries.get(info.id)!.s.stop();
    await until('stopped', () => info.status === 'stopped');
  };
  const users = (store = p.store) => store.readTranscript(s.info.id).flatMap((e) => (e.kind === 'user' ? [e.text] : []));
  const beat = (m: MachineManager, now: number) => (m as unknown as { unreportedPass?(now: number): void }).unreportedPass?.(now);
  return { ...p, tmp, id: s.info.id, s, notes, lost, stopped, users, beat, portal, online };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const how of ['dies', 'dies, never live'] as const) {
  test(`w10691: a check-in whose new agent host ${how} before taking it is sent again, itself, once`, async (t) => {
    const w = await setup(t);
    await w.stopped();
    losses.push(how);
    w.sessions.send(w.id, WAKE, 'system');
    await until('the check-in reached it', () => w.users().length === 2);
    await wait(150);
    assert.deepEqual(w.users(), ['first', WAKE], 'the check-in itself, not a general resume, and once');
    assert.ok(w.notes.some((n) => /did not reach it .*sends it again/.test(n)), w.notes.join('\n'));
  });
}

test('w10691: a check-in with its machine when the portal restarts is still known after it, and sent again', async (t) => {
  const w = await setup(t);
  await w.stopped();
  losses.push('silent');
  w.sessions.send(w.id, WAKE, 'system');
  await wait(50);
  w.store.flush();
  await w.store.saved();
  const old = w.mm;
  const next = w.portal();
  // The old process is gone: its links with it.
  for (const l of (old as unknown as { links: Map<string, { ws: { terminate(): void } }> }).links.values()) l.ws.terminate();
  await until('online again', () => next.mm.isOnline('mx') && next.mm.protocolOf('mx') !== undefined, 15_000);
  w.beat(next.mm, Date.now() + 5 * 60_000);
  await wait(50);
  assert.deepEqual(w.users(next.store), ['first'], 'its start may still be under way');
  w.beat(next.mm, Date.now() + 11 * 60_000);
  await until('the check-in reached it', () => w.users(next.store).length === 2);
  assert.deepEqual(w.users(next.store), ['first', WAKE]);
  w.beat(next.mm, Date.now() + 60 * 60_000);
  await wait(50);
  assert.equal(w.users(next.store).length, 2, 'taken: never sent again');
});

test('w10691: a check-in its worker took is not sent again when its process ends later', async (t) => {
  const w = await setup(t);
  w.sessions.send(w.id, WAKE, 'system');
  await until('taken', () => w.users().length === 2);
  await w.stopped();
  w.beat(w.mm, Date.now() + 60 * 60_000);
  await wait(100);
  assert.equal(w.users().length, 2);
});

test('w10691: a host that dies at every start ends the tries, and the check-in is said lost', async (t) => {
  const w = await setup(t);
  await w.stopped();
  losses.push(...Array<Loss>(8).fill('dies'));
  w.sessions.send(w.id, WAKE, 'system');
  await until('given up', () => w.lost.length === 1);
  await wait(150);
  assert.deepEqual(w.lost, [WAKE]);
  assert.equal(losses.length, 4, 'the first try and three more');
  assert.deepEqual(w.users(), ['first']);
});

test('w10691: a worker stopped on purpose gets nothing sent again', async (t) => {
  const w = await setup(t);
  await w.stopped();
  losses.push('silent');
  w.sessions.send(w.id, WAKE, 'system');
  await wait(50);
  w.mm.stoppedOnPurpose(w.s as Parameters<MachineManager['stoppedOnPurpose']>[0]);
  w.beat(w.mm, Date.now() + 60 * 60_000);
  await wait(100);
  assert.deepEqual(w.users(), ['first']);
});

for (const refused of [
  'its previous agent host (pid 24748) is still being stopped; send again in a minute',
  // 2026-12-23 15:49Z: a worker's check-in fired while its released sandbox was trimmed, and it stayed in error.
  'sandbox slot3 is cleanup (trimming the Library caches (released))',
]) test(`w10691: a start refused for something that passes keeps the check-in queued: ${refused}`, async (t) => {
  const w = await setup(t);
  await w.stopped();
  losses.push({ refused });
  w.sessions.send(w.id, WAKE, 'system');
  await until('refused', () => losses.length === 0);
  await wait(100);
  assert.notEqual(w.s.info.status, 'error', `${w.s.info.statusDetail}`);
  w.sessions.drain(Date.now() + 2 * 60_000);
  await until('the check-in reached it', () => w.users().length === 2);
});

test('w11593: a message sent again while its process has it is not handed to it twice', async (t) => {
  const w = await setup(t);
  w.s.send(WAKE, 'system', 'uuid-1');
  await until('the check-in reached it', () => w.users().length === 2 && w.s.info.status === 'idle');
  w.s.send(WAKE, 'system', 'uuid-1');
  w.s.send('later', 'system', 'uuid-2');
  await until('the later message reached it', () => w.users().includes('later'));
  assert.deepEqual(w.users(), ['first', WAKE, 'later']);
});
