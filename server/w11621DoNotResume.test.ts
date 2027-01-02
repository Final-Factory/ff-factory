import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import type { SessionInfo } from '../shared/types.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { MachineManager } from './machines.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import { startTestMachine } from './testMachine.ts';
import { agentsRoom, BEN, CARA, firstTurn, LOTH, OWNERS, PEOPLE, putRequests, setupOnMachine, sleep, until } from './orchestratorsTestKit.ts';

// w11621, 2026-12-26: beast, m5 and m3 were held, with 43 stopped workers on beast alone. 9 of them had to stay stopped (their
// work was replaced, moved or merged), yet a message waiting for one would have started it the moment the hold lifted.

const REASON = 'its work moved to a newer worker';
const asTurn = (h: object, from: 'human' | 'system') => Object.defineProperty(h, 'turnFrom', { get: () => from, configurable: true });

/** Two stopped workers on pc, `a` on w1 and `b` on w2, and the calls the tests make. */
async function scene(t: TestContext) {
  const env = await setupOnMachine(t, { people: OWNERS }, { sandboxes: ['alpha', 'beta'] });
  agentsRoom(env.agents, ['pc']);
  const file = path.join(env.dir, 'config.json');
  fs.writeFileSync(file, '{}\n');
  const was = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = file;
  t.after(() => {
    if (was === undefined) delete process.env.FFSB_CONFIG;
    else process.env.FFSB_CONFIG = was;
  });
  putRequests(env.store, [{ id: 'w1', by: LOTH, status: 'queued', queuedFor: { at: new Date().toISOString() } }, { id: 'w2', by: LOTH, status: 'queued', queuedFor: { at: new Date().toISOString() } }]);
  const disp = env.dispatcher();
  asTurn(disp, 'human');
  const worker = async (work: string, sandbox: string) => {
    const r = await env.call(disp.info, 'start_agent', { work_id: work, prompt: 'Do it', title: `${work}: the work`, sandbox: `pc/${sandbox}` });
    assert.ok(!r.isError, r.text);
    const info = env.store.sessions.get(/Started agent (\w+)/.exec(r.text)![1])!;
    await firstTurn(info);
    await env.sessions.get(info.id).stop();
    await until(`${info.id} stopped`, () => info.status === 'stopped');
    return info;
  };
  const a = await worker('w1', 'alpha');
  const b = await worker('w2', 'beta');
  const tool = (args: Record<string, unknown>, who: SessionInfo = disp.info) => env.call(who, 'do_not_resume', args);
  const mark = async (id = a.id, extra: Record<string, unknown> = {}) => {
    const r = await tool({ action: 'set', session_ids: [id], reason: REASON, ...extra });
    assert.ok(!r.isError, r.text);
    return r.text;
  };
  const hold = async (extra: Record<string, unknown> = {}) => {
    const r = await env.call(disp.info, 'hold_machine', { machine: 'pc', action: 'hold', scope: 'agents', words: 'Hold agents on pc', who: 'Lothsahn', ...extra });
    assert.ok(!r.isError, r.text);
    return r.text;
  };
  const lift = async () => {
    const r = await env.call(disp.info, 'hold_machine', { machine: 'pc', action: 'lift' });
    assert.ok(!r.isError, r.text);
    return r.text;
  };
  return { ...env, disp, a, b, tool, mark, hold, lift };
}
type Scene = Awaited<ReturnType<typeof scene>>;

const got = (s: Pick<Scene, 'store'>, id: string, text: string) => s.store.readTranscript(id).some((e) => e.kind === 'user' && e.text.includes(text));
const kept = (s: Pick<Scene, 'sessions'>, id: string) => s.sessions.waitingFor(id).map((q) => q.text);

/** Several drains later the worker is still stopped, and `text` is kept for it. */
async function staysStopped(s: Pick<Scene, 'store' | 'sessions'>, id: string, text: string) {
  for (let i = 0; i < 5; i++) {
    s.sessions.drainSoon();
    await sleep(30);
  }
  assert.equal(s.store.sessions.get(id)!.status, 'stopped');
  assert.equal(got(s, id, text), false, 'never delivered');
  assert.equal(kept(s, id).filter((x) => x.includes(text)).length, 1, `kept once: ${JSON.stringify(kept(s, id))}`);
}

test('w11621: with no mark, a message starts a stopped worker as before', async (t) => {
  const s = await scene(t);
  s.sessions.send(s.a.id, 'carry on', 'orchestrator');
  await until('delivered', () => got(s, s.a.id, 'carry on'));
  assert.equal(s.a.noResume, undefined);
});

test('w11621: a message to a marked worker is refused at once, with the reason and who took over', async (t) => {
  const s = await scene(t);
  await s.mark(s.a.id, { took_over: s.b.id });
  for (const from of ['human', 'orchestrator'] as const) assert.throws(() => s.sessions.send(s.a.id, 'carry on', from), new RegExp(`not delivered: worker ${s.a.id} is marked "do not resume" \\(${REASON}.*${s.b.id} took over its work`));
  const r = await s.call(s.disp.info, 'message_agent', { session_id: s.a.id, text: 'carry on' });
  assert.equal(r.isError, true);
  assert.match(r.text, new RegExp(`${REASON}.*${s.b.id} took over`));
  assert.deepEqual(kept(s, s.a.id), []);
  assert.equal(s.a.status, 'stopped');
});

const STARTS: [string, string, (s: Scene) => unknown][] = [
  ['a timer', 'timer note', (s) => (s.agents.timers as unknown as { host: { deliver(id: string, text: string): void } }).host.deliver(s.a.id, '[timer] timer note')],
  ['its own check-in', 'check-in note', (s) => {
    s.agents.waker.schedule(s.a.id, 30, 'check-in note');
    assert.ok(s.agents.waker.fireEarly(s.a.id, 'its job ended'));
  }],
  ["an unblocked gate's resume", 'gate clear note', (s) => {
    s.agents.waker.schedule(s.a.id, 30, 'gate clear note', 'w1');
    assert.ok(s.agents.waker.fireEarly(s.a.id, 'its blocker cleared'));
  }],
  ['a ledger event', 'ledger event', (s) => s.sessions.send(s.a.id, '[ledger] ledger event on w1', 'system')],
  ['a message its computer never took', 'lost message', (s) => s.sessions.sendAgain({ id: s.a.id, uuid: 'lost-1', text: 'lost message', from: 'human' }, 'its host died')],
];
for (const [what, text, start] of STARTS)
  test(`w11621: ${what} does not start a marked worker: kept, listed, and sent once the mark is cleared`, async (t) => {
    const s = await scene(t);
    await s.mark();
    await start(s);
    await until(`${what} is kept`, () => kept(s, s.a.id).some((x) => x.includes(text)));
    await staysStopped(s, s.a.id, text);
    assert.match((await s.tool({ action: 'list', machine: 'pc' })).text, new RegExp(`${s.a.id}[^]*kept message[^]*${text}`));
    const clear = await s.tool({ action: 'clear', session_ids: [s.a.id], reason: 'it goes on after all' });
    assert.ok(!clear.isError, clear.text);
    await until('delivered after the clear', () => got(s, s.a.id, text));
    assert.deepEqual(kept(s, s.a.id), []);
  });

test("w11621: a harness message repeated to a marked worker is kept once, and dropQueued keeps it", async (t) => {
  const s = await scene(t);
  await s.mark();
  for (let i = 0; i < 3; i++) s.sessions.send(s.a.id, 'the same event', 'system');
  assert.equal(s.sessions.dropQueued(s.a.id, 'the test'), 0);
  await staysStopped(s, s.a.id, 'the same event');
});

test('w11621: lifting a hold starts the workers whose messages waited, never the marked one', async (t) => {
  const s = await scene(t);
  await s.hold();
  for (const w of [s.a, s.b]) s.sessions.send(w.id, 'go on', 'orchestrator');
  await until('both wait', () => kept(s, s.a.id).length === 1 && kept(s, s.b.id).length === 1);
  assert.match(await s.mark(), /kept message \(orchestrator/);
  const said = await s.lift();
  assert.match(said, new RegExp(`DO NOT RESUME[^\\n]*${s.a.id} \\(${REASON}\\), 1 message\\(s\\) kept`));
  await until('the unmarked one goes', () => got(s, s.b.id, 'go on'));
  await staysStopped(s, s.a.id, 'go on');
});

for (const kind of ['drain', 'config hold'] as const)
  for (const by of ['worker', 'request'] as const)
    test(`w11621: a ${kind} lets a named ${by} through and holds the rest, and the read-back says who may start`, async (t) => {
      const s = await scene(t);
      const held = async (except: string[]) => {
        if (kind === 'drain') return s.hold({ except });
        const r = await s.call(s.disp.info, 'set_app_config', { key: 'placement.hold', value: { pc: { why: 'held for the trial', except } }, reason: 'the partial lift' });
        assert.ok(!r.isError, r.text);
        return r.text;
      };
      await held([]);
      for (const w of [s.a, s.b]) s.sessions.send(w.id, 'go on', 'orchestrator');
      await until('both wait', () => kept(s, s.a.id).length === 1 && kept(s, s.b.id).length === 1);
      const said = await held([by === 'worker' ? s.b.id : 'w2']);
      assert.match(said, new RegExp(`MAY START here now: ${s.b.id} \\(w2\\)[^\\n]*\\n[^\\n]*HELD until the lift: ${s.a.id} \\(w1\\), 1 message`));
      s.sessions.drainSoon();
      await until('the named one goes', () => got(s, s.b.id, 'go on'));
      await staysStopped(s, s.a.id, 'go on');
    });

test('w11621: the mark wins over an exception that names its worker', async (t) => {
  const s = await scene(t);
  await s.mark();
  const said = await s.hold({ except: [s.a.id] });
  assert.match(said, new RegExp(`worker ${s.a.id} stays stopped: marked`));
  s.sessions.send(s.a.id, 'an event', 'system');
  await staysStopped(s, s.a.id, 'an event');
});

test("w11621: a worker exception opens the computer to no new worker, and a bad or unknown id is said", async (t) => {
  const s = await scene(t);
  await s.hold({ except: [s.b.id] });
  putRequests(s.store, [{ id: 'w9', by: LOTH, status: 'queued', queuedFor: { at: new Date().toISOString() } }]);
  const no = await s.call(s.disp.info, 'start_agent', { work_id: 'w9', prompt: 'Do it', title: 'w9: new', sandbox: 'pc/alpha', extra_agent: true });
  assert.equal(no.isError, true);
  assert.match(no.text, /drained/);
  const bad = await s.call(s.disp.info, 'hold_machine', { machine: 'pc', action: 'hold', words: 'Hold agents on pc', who: 'Lothsahn', except: ['beast'] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /neither a request id/);
  assert.match(await s.hold({ except: ['deadbeef'] }), /deadbeef: no such worker here/);
});

test('w11621: the mark, its kept messages and the check-in survive a portal restart, whose resumes do not start it', async (t) => {
  const s = await scene(t);
  await s.mark();
  s.sessions.send(s.a.id, 'an event before the restart', 'system');
  await until('kept', () => kept(s, s.a.id).length === 1);
  // Stop the first portal before copying its dataDir so no debounced store write renames a .tmp file mid-cpSync (w11883).
  await s.pc.stop();
  s.agents.close();
  s.agents.orchestrators.close();
  s.sessions.stopAll();
  await sleep(60);
  s.store.flush();
  const dir = `${s.dir}-again`;
  let stop = async () => {};
  let store: Store | undefined;
  let sessions: SessionManager | undefined;
  let agents: Agents | undefined;
  t.after(async () => {
    await stop();
    agents?.close();
    agents?.orchestrators.close();
    sessions?.stopAll();
    await sleep(60);
    store?.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  fs.cpSync(s.dir, dir, { recursive: true });
  const cfg = { ...s.cfg, dataDir: dir };
  store = new Store(dir);
  sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  const pc = await startTestMachine(machines, { sandboxes: ['alpha', 'beta'] });
  stop = () => pc.stop();
  const again = { store, sessions };
  assert.equal(store.sessions.get(s.a.id)!.noResume?.reason, REASON);
  sessions.send(s.a.id, 'FF Factory restarted: continue', 'system');
  await staysStopped(again, s.a.id, 'FF Factory restarted: continue');
  await staysStopped(again, s.a.id, 'an event before the restart');
  agents.doNotResume({ action: 'clear', session_ids: [s.a.id], reason: 'it goes on' }, { role: 'dispatcher' });
  await until('both go, in order', () => got(again, s.a.id, 'an event before the restart') && got(again, s.a.id, 'FF Factory restarted: continue'), 10_000);
});

test("w11621: marking changes nothing else of the session, and only the dispatcher or an owner's orchestrator may", async (t) => {
  const s = await scene(t);
  const before = structuredClone(s.a);
  const loth = s.chat(LOTH).info;
  assert.ok(!(await s.tool({ action: 'set', session_ids: [s.a.id], reason: REASON }, loth)).isError);
  assert.match(s.a.noResume!.by, /Lothsahn's orchestrator/);
  const { noResume: _mark, ...rest } = structuredClone(s.a);
  assert.deepEqual(rest, before);
  assert.ok(!(await s.tool({ action: 'clear', session_ids: [s.a.id], reason: 'done with it' }, loth)).isError);
  assert.deepEqual(structuredClone(s.a), before);
  const cara = await s.tool({ action: 'set', session_ids: [s.a.id], reason: REASON }, s.chat(CARA).info).catch((e: Error) => ({ isError: true, text: e.message }));
  assert.equal(cara.isError, true, cara.text);
  assert.ok(!(await s.tool({ action: 'list' }, s.chat(BEN).info)).isError);
});

test('w11621: a set is all or none: refused for a worker mid-turn, an unknown successor, or no reason', async (t) => {
  const s = await scene(t);
  const status = s.b.status;
  s.b.status = 'running';
  const busy = await s.tool({ action: 'set', session_ids: [s.a.id, s.b.id], reason: REASON });
  s.b.status = status;
  assert.equal(busy.isError, true);
  assert.match(busy.text, /mid-turn.*nothing was marked/);
  assert.equal((await s.tool({ action: 'set', session_ids: [s.a.id], reason: REASON, took_over: 'w999' })).isError, true);
  assert.equal((await s.tool({ action: 'set', session_ids: [s.a.id] })).isError, true);
  assert.equal(s.a.noResume, undefined);
});
