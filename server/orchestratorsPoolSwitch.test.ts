/**
 * w8685: a person's pool setting changes, and their requests Blocked on the old pool's usage limit are looked at again at
 * once (Orchestrators.poolChanged). One of the server/orchestrators*.test.ts files; helpers in orchestratorsTestKit.ts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import { poolForRef, type GatePoolToken } from './usageGate.ts';
import { setVaultContext } from './vault.ts';
import { useFakeVault } from './testVault.ts';
import { agentsRoom, LOTH_TOKEN, POOL_HELD_UNTIL, putRequests, setupOnMachine, startedFor, until, page } from './orchestratorsTestKit.ts';

const BEN_TOKEN = 'vault-ben-1 …CAAA';
type Env = Awaited<ReturnType<typeof setupOnMachine>>;

/**
 * Ben's and lothsahn's pools, each serving or held as `serving` says: as the usage gate reads them (index.ts gateFacts) and
 * as the vault answers a run (a held pool's run waits: machineRunEnv throws PoolHeldError). `asked` is the pool of each run
 * the vault gave a token to. Lothsahn's work starts on ben's pool, his setting on the morning of 2026-12-06.
 */
function twoPools(t: { after: (fn: () => void) => void }, env: Env) {
  const { agents } = env;
  const serving: Record<string, boolean> = { ben: true, lothsahn: true };
  const asked: string[] = [];
  const tok = (who: string, last4: string): GatePoolToken => ({ name: `vault-${who}-1`, last4, priority: serving[who], view: serving[who] ? { state: 'ok' } : { state: 'held', until: POOL_HELD_UNTIL } });
  const pools = (): [string, GatePoolToken[]][] => [
    ['ben', [tok('ben', 'CAAA')]],
    ['lothsahn', [tok('lothsahn', 'EAAA')]],
  ];
  const ok = useFakeVault();
  const forRun = ok.vault.forRun.bind(ok.vault);
  useFakeVault({
    poolOf: (p: string) => agents.poolOf(p),
    vault: {
      forRun: ((run: { userId?: string; claudeOwner?: string; role?: string }, o: { claude: boolean }) => {
        // Workers only: the dispatcher keeps running (it moved off the held token on 2026-12-06, w5921).
        if (run.role !== 'workers') return forRun(run as never, o as never);
        const pool = run.claudeOwner ?? run.userId ?? 'ben';
        if (o.claude && serving[pool] === false) return { env: {}, problems: [], claudeHold: { why: `every token is at a limit (vault-${pool}-1: weekly 100%): the first frees up Mon 12:50Z`, next: POOL_HELD_UNTIL, account: { label: `vault-${pool}-1 …${tok(pool, pool === 'ben' ? 'CAAA' : 'EAAA').last4}`, owner: pool, why: 'weekly 100%', until: POOL_HELD_UNTIL } } };
        if (o.claude) asked.push(pool);
        return forRun({ ...run, userId: pool } as never, o as never);
      }) as never,
    } as never,
  });
  t.after(() => setVaultContext(undefined));
  const a = agents as unknown as { usageRef: (ref: string) => unknown; usagePool: (ref: string) => unknown };
  a.usageRef = (ref) => poolForRef(ref, pools());
  a.usagePool = (ref) => poolForRef(ref, pools());
  agents.hasPool = () => true;
  agents.setPool('lothsahn', 'ben', page('Lothsahn'));
  return { serving, asked, pools, usageClear: (ref: string) => poolForRef(ref, pools())?.serves };
}

/** Lothsahn's request w1 with a worker whose next message could not start: ben's pool, where his work ran, is at its limit. */
async function heldOnBens(t: { after: (fn: () => void) => void }, env: Env) {
  const { store, agents, dispatcher, call, sessions } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }]);
  const p = twoPools(t, env);
  const a = await startedFor(env, 'w1', { extra_agent: false });
  assert.equal(p.asked.at(-1), 'ben', "his worker ran on ben's pool");
  p.serving.ben = false;
  const sent = await call(dispatcher().info, 'message_agent', { session_id: a.id, work_id: 'w1', text: 'Fix the Test Runner failure on #1552.' });
  assert.equal(sent.isError, false, sent.text);
  const w1 = store.work.get('w1')!;
  assert.equal(w1.status, 'blocked');
  assert.equal(w1.blocked?.kind, 'usage');
  assert.equal(w1.blocked?.ref, BEN_TOKEN, "Blocked on ben's token");
  assert.equal(sessions.parked(a.id).length, 1);
  return { ...p, a };
}

const delivered = (env: Env, id: string, text: string) => env.store.readTranscript(id).some((e) => e.kind === 'user' && e.text.includes(text));

test("w8685: a worker held on ben's pool at its limit starts on lothsahn's own pool as soon as his pool setting changes to it, with no message sent", async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { store, agents, dispatcher, heard, sessions } = env;
  const { a, asked } = await heldOnBens(t, env);
  const runs = asked.length;
  // 16:16Z on 2026-12-06: set_pool "self". Nothing else is done: no message, no decide_work, no watch tick.
  agents.setPool('lothsahn', 'self', page('Lothsahn'));
  const w1 = store.work.get('w1')!;
  assert.equal(w1.status, 'active', 'the stale gate is gone');
  assert.equal(w1.blocked, undefined);
  assert.match(w1.log.join('\n'), /unblocked.*vault-ben-1 …CAAA's usage limit cleared \(lothsahn's work runs on the portal pool now \(their pool setting\), which has room \(w8685\)\)/);
  assert.match(agents.waker.pending(a.id)?.note ?? '', /^w1 is unblocked: /, 'its worker is resumed by the change itself');
  (agents.waker as unknown as { fire(id: string, tries: number): void }).fire(a.id, 0);
  await until('the parked message and the resume reach it', () => delivered(env, a.id, 'Fix the Test Runner failure on #1552.') && delivered(env, a.id, 'w1 is unblocked: '), 30_000);
  assert.equal(sessions.parked(a.id).length, 0);
  assert.ok(asked.length > runs, 'its process started');
  assert.deepEqual([...new Set(asked.slice(runs))], ['lothsahn'], "on lothsahn's own pool, never ben's");
  assert.equal(heard(dispatcher().info.id, '[ledger] w1').length, 0, 'the dispatcher is not asked to start it');
});

test("w8685: when the pool the setting changes to is held too, the request's blocker follows it: that pool's token and reset, cleared when THAT pool has room", async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { store, agents, o, sessions } = env;
  const { a, serving, usageClear } = await heldOnBens(t, env);
  const watch = new BlockerWatch({ store, orchestrators: o, usageClear, now: () => Date.parse('2026-10-12T12:35:00Z') });
  serving.lothsahn = false;
  agents.setPool('lothsahn', 'self', page('Lothsahn'));
  const w1 = store.work.get('w1')!;
  assert.equal(w1.status, 'blocked');
  assert.equal(w1.blocked?.ref, LOTH_TOKEN, "the ledger names the pool he runs on now, not ben's");
  assert.equal(w1.blocked?.until, POOL_HELD_UNTIL);
  assert.match(w1.blocked?.what ?? '', /^lothsahn's Claude pool: held \(lothsahn's work runs on the portal pool now/);
  assert.match(w1.log.join('\n'), /its usage blocker moved from vault-ben-1 …CAAA's usage limit.* to vault-lothsahn-1 …EAAA's usage limit.*, which is held too \(w8685\)/);
  assert.equal(agents.waker.pending(a.id), undefined, 'nothing is resumed onto a held pool');
  // Ben's pool frees: no longer his pool, so nothing moves.
  serving.ben = true;
  await watch.tick();
  assert.equal(store.work.get('w1')!.status, 'blocked');
  sessions.drain();
  assert.equal(sessions.parked(a.id).length, 1);
  // His own frees: the watch clears the gate and resumes the worker, as for any usage gate.
  serving.lothsahn = true;
  assert.match((await watch.tick()).get('w1') ?? '', /^clear: /);
  assert.equal(store.work.get('w1')!.status, 'active');
  assert.match(agents.waker.pending(a.id)?.note ?? '', /^w1 is unblocked: /);
  agents.waker.cancel(a.id);
});

test("w8685: a switch made before FF Factory looked (the pass at its start) clears the stale blockers and starts NOTHING: no resume, the parked message waits for the worker's next one, and the dispatcher hears the list once", async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { store, agents, o, dispatcher, call, heard, sessions } = env;
  const { a, asked } = await heldOnBens(t, env);
  // A request with no worker yet, blocked on ben's pool by the dispatcher, and ben's own request there, which is not stale.
  putRequests(store, [{ id: 'w2' }, { id: 'w3', by: { userId: 'ben', name: 'Ben' } as never }]);
  for (const id of ['w2', 'w3']) {
    const r = await call(dispatcher().info, 'decide_work', { id, action: 'block', note: 'pool held', blocker: { kind: 'usage', ref: 'vault-ben-1', what: "ben's Claude pool" } });
    assert.equal(r.isError, false, r.text);
  }
  // The setting as it was saved on 2026-12-06, by code that did not look at the gates.
  const real = o.poolChanged.bind(o);
  (o as unknown as { poolChanged: unknown }).poolChanged = () => ({ released: [], moved: [] });
  agents.setPool('lothsahn', 'self', page('Lothsahn'));
  (o as unknown as { poolChanged: unknown }).poolChanged = real;
  assert.equal(store.work.get('w1')!.blocked?.ref, BEN_TOKEN, 'as on 2026-12-06: still Blocked on a pool he left');
  // A check-in of its own that the block holds (w829): stamp hands those back when a block ends, which would wake it.
  store.work.get('w1')!.heldCheckIns = [{ session: a.id, note: 'look at CI', at: new Date().toISOString() } as never];
  const runs = asked.length;
  assert.deepEqual(o.poolChanged(undefined, { quiet: true }), { released: ['w1', 'w2'], moved: [] });
  const w1 = store.work.get('w1')!;
  assert.equal(w1.status, 'active');
  assert.equal(w1.blocked, undefined);
  assert.match(w1.log.join('\n'), /unblocked, nothing started: .*its worker \S+ stays stopped and its parked message waits for its next message; a check-in the b/, 'the held check-in is dropped, not handed back (the log line is clipped)');
  assert.equal(w1.heldCheckIns, undefined);
  assert.equal(store.work.get('w2')!.status, 'new', 'no worker: the dispatcher has it to start');
  assert.equal(store.work.get('w3')!.status, 'blocked', "ben's own request still waits on ben's pool");
  assert.equal(agents.waker.pending(a.id), undefined, 'no resume is set');
  sessions.drain();
  await new Promise((r) => setTimeout(r, 200));
  sessions.drain();
  assert.equal(sessions.parked(a.id).length, 1, 'its message stays parked though no usage gate holds it');
  // A check-in or another gate's resume (the harness's own messages) does not start it either: it parks with the rest.
  sessions.send(a.id, 'Your check-in is due: look at CI.', 'system');
  sessions.drain();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(sessions.parked(a.id).length, 2, 'the check-in waits with it');
  assert.equal(asked.length, runs, 'no process was started');
  assert.ok(!delivered(env, a.id, 'Fix the Test Runner failure on #1552.'));
  assert.ok(store.readTranscript(a.id).some((e) => e.kind === 'system' && /released without starting it \(w8685\)/.test(e.text)));
  await until('the dispatcher hears the list', () => heard(dispatcher().info.id, '[ledger] FF Factory started and found 2 requests').length === 1);
  assert.match(heard(dispatcher().info.id, '[ledger] FF Factory started')[0].text, /w1, w2\. The stale blocker is cleared on each and NOTHING was started or messaged.* With a worker, nothing to do now: w1\. .* With no worker, new again and yours to decide like any new request .*: w2\./);
  assert.deepEqual(o.poolChanged(undefined, { quiet: true }), { released: [], moved: [] }, 'nothing left for a second start');
  // Its person wants it going: the next message takes the parked one with it, on his own pool.
  const go = await call(dispatcher().info, 'message_agent', { session_id: a.id, work_id: 'w1', text: 'Carry on now.' });
  assert.equal(go.isError, false, go.text);
  await until('both messages reach it', () => delivered(env, a.id, 'Fix the Test Runner failure on #1552.') && delivered(env, a.id, 'Your check-in is due') && delivered(env, a.id, 'Carry on now.'), 30_000);
  assert.equal(sessions.parked(a.id).length, 0);
  assert.deepEqual([...new Set(asked.slice(runs))], ['lothsahn']);
});
