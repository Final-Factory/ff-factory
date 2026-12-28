// w11801: a link is up 8 to 25 s before its daemon's first hello, and until then the portal knows nothing of what the daemon can
// do: a start asked for in between was refused as if it made no light folders (lothdesktop, 2026-12-28 about 18:06Z).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { WebSocket } from 'ws';
import type { Machine } from '../shared/types.ts';
import { PROTOCOL_VERSION } from './machineProtocol.ts';
import { putRequests, setup } from './orchestratorsTestKit.ts';
import { until } from './testMachine.ts';

/** A daemon's end of a link: it says nothing by itself but the answer to a light folder's creation. */
class FakeLink extends EventEmitter {
  readonly asked: string[] = [];
  say(msg: unknown) {
    this.emit('message', JSON.stringify(msg));
  }
  hello() {
    this.say({ type: 'hello', protocol: PROTOCOL_VERSION, home: '/home/x', live: [], info: { platform: 'linux' }, lightFolders: true });
  }
  send(text: string) {
    const m = JSON.parse(text) as { type: string; id: string; op?: string; sandbox?: string };
    this.asked.push(m.type);
    if (m.type !== 'sandbox' || m.op !== 'create') return;
    const made = { id: m.sandbox, kind: 'light', path: `/ffw/agent-work/${m.sandbox}`, branch: '', base: '', purpose: '', status: 'ready', sessionIds: [], unity: { state: 'stopped' }, createdAt: new Date().toISOString() };
    setImmediate(() => {
      this.say({ type: 'sandboxes', list: [made] });
      this.say({ type: 'sandbox_result', id: m.id, ok: true, text: 'made' });
    });
  }
  ping() {}
  close() {
    this.emit('close');
  }
  terminate() {
    this.emit('close');
  }
}

/** Agent-only w1 and a computer whose link is up (unless `offline`) and has said no hello. */
function env(t: Parameters<typeof setup>[0], o: { offline?: true; machine?: Partial<Machine> } = {}) {
  const e = setup(t, { hostAlpha: false });
  e.store.putMachine({
    id: 'pc', host: 'pc', purpose: 'test', status: 'ready', online: false, repoPath: '/repo', home: '/ffw', root: '/ffw', portalUrl: 'http://127.0.0.1:1',
    sandboxRoot: '/ffw/sandboxes', maxSandboxes: 1, maxAgentsPerSandbox: 2, maxUnity: 1, agentLimit: 3, sandboxes: [], sessionIds: [], createdAt: new Date().toISOString(), ...o.machine,
  } as Machine);
  putRequests(e.store, [{ id: 'w1', status: 'new', needs: 'agent', repo: 'Final-Factory/ff-factory' }]);
  const link = new FakeLink();
  if (!o.offline) e.machines.attach('pc', link as unknown as WebSocket);
  let answered = false;
  const start = () =>
    e.call(e.dispatcher().info, 'start_agent', { machine: 'pc', prompt: 'Do it', title: 'w1: Job', work_id: 'w1' }).finally(() => {
      answered = true;
    });
  const waits = () => (e.machines as unknown as { helloWaits: Map<string, Set<unknown>> }).helloWaits.get('pc')?.size ?? 0;
  return { ...e, link, start, waits, answered: () => answered, workers: () => e.store.work.get('w1')!.sessionIds };
}

test('w11801: a start on a computer that has just connected waits for its hello, then runs there', async (t) => {
  const e = env(t);
  const p = e.start();
  await until('the start waits, or is answered', () => e.waits() === 1 || e.answered());
  assert.equal(e.answered(), false, 'not refused before the hello');
  assert.ok(!e.link.asked.includes('sandbox'), 'nothing is made before the hello');
  e.link.hello();
  const r = await p;
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Started agent/);
  assert.equal(e.workers().length, 1);
  assert.equal(e.store.sessions.get(e.workers()[0]!)!.machineSandbox, 'agent1');
  assert.equal(e.waits(), 0);
});

test('w11801: with no hello the wait ends by itself, and the refusal says so', async (t) => {
  const e = env(t);
  e.machines.helloWaitMs = 300;
  const r = await e.start();
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /pc's daemon is connected but has not said hello within .* s of connecting/);
  assert.doesNotMatch(r.text, /makes no light agent folders/);
  assert.equal(e.workers().length, 0);
  assert.equal(e.waits(), 0);
  // The bound counts from the connection: a later start on the same silent link does not wait it out again.
  e.machines.helloWaitMs = 1;
  assert.match((await e.start()).text, /has not said hello/);
});

test('w11801: a link that drops while a start waits ends the wait at once', async (t) => {
  const e = env(t);
  const p = e.start();
  await until('the start waits, or is answered', () => e.waits() === 1 || e.answered());
  e.link.close();
  const r = await p;
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /pc went offline before its daemon said hello/);
  assert.equal(e.workers().length, 0);
});

// Each leaves the bound at its full minute: `waited` proves the refusal did not sit in the wait.
const PROMPT: [string, Parameters<typeof env>[1], RegExp][] = [
  ['an offline computer', { offline: true }, /pc is offline/],
  ['a paused computer that has just connected', { machine: { pause: { paused: true, by: 'Ben', at: new Date().toISOString() } as unknown as Machine['pause'] } }, /pause/i],
];
for (const [what, o, why] of PROMPT) {
  test(`w11801: ${what} is refused without a wait`, async (t) => {
    const e = env(t, o);
    let waited = false;
    const real = e.machines.awaitHello.bind(e.machines);
    e.machines.awaitHello = async (id) => {
      const p = real(id);
      waited ||= e.waits() > 0;
      return p;
    };
    const r = await e.start();
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, why);
    assert.equal(waited, false);
    assert.equal(e.workers().length, 0);
  });
}
