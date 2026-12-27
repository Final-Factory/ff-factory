import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkRouteBody, type RouteBody } from '../shared/projectRoute.ts';
import { signPersonWordsProof } from './masterMessage.ts';
import { routeWordsVerified } from './projectRoute.ts';
import { LOTH, putRequests, twoComputers } from './orchestratorsTestKit.ts';

// w11585, 2026-12-26: lothsahn typed WORDS in their All projects chat, while their hold of LothDesktop was in force. Their
// orchestrator's update_work answered "HOLD ALREADY IN FORCE ... the ask is spent", though the hold had no exception, and the
// dispatcher's hold_machine then refused, though the hub had signed that they wrote the words.

const WORDS = 'Let the trial worker w11543 run on LothDesktop and keep the hold for everything else. When All projects says a computer is proven, lift that computer\'s hold and start the work there.';
const LIFT_WORDS = 'Lift the hold on LothDesktop now please';
const SECRET = 'ab'.repeat(32);
const PROJECT = 'ff-factory';

/** The turn a chat is in: a person's own message's, or the harness's. */
const asTurn = (h: object, from: 'human' | 'system') => Object.defineProperty(h, 'turnFrom', { get: () => from, configurable: true });

/** pc held for agents by Lothsahn, with no exception; the chat is in a turn that is not theirs. */
async function heldScene(t: TestContext) {
  const env = await twoComputers(t);
  const file = path.join(env.dir, 'config.json');
  fs.writeFileSync(file, '{}\n');
  const was = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = file;
  t.after(() => {
    if (was === undefined) delete process.env.FFSB_CONFIG;
    else process.env.FFSB_CONFIG = was;
  });
  putRequests(env.store, [{ id: 'w11543', status: 'active', by: LOTH }, { id: 'w5814', status: 'active', by: LOTH }]);
  const disp = env.dispatcher();
  asTurn(disp, 'human');
  const set = await env.call(disp.info, 'hold_machine', { machine: 'pc', action: 'hold', scope: 'agents', words: 'Hold new work on LothDesktop', who: 'Lothsahn' });
  assert.ok(!set.isError, set.text);
  asTurn(disp, 'system');
  const loth = env.chat(LOTH);
  asTurn(loth, 'system');
  const w = env.store.work.get('w11543')!;
  w.humanAsked = false;
  env.store.putWork(w);
  const drain = () => env.store.machines.get('pc')!.drain;
  const ask = (hold: object, words: string) => env.call(loth.info, 'update_work', { id: 'w11543', hold: { machine: 'pc', ...hold }, words });
  /** What the hub sends, received as the project's /internal/route receives it. */
  const route = (id: string, words: string, over: Partial<RouteBody> = {}, project = PROJECT) => {
    const personWordsProof = signPersonWordsProof(SECRET, { project, id, person: LOTH.userId, at: Date.now(), personWords: words });
    const b = checkRouteBody(JSON.parse(JSON.stringify({ id, person: LOTH.userId, message: `Do what they ask: "${words}"`, personWords: words, personWordsProof, ...over })));
    assert.ok(typeof b !== 'string', String(b));
    const verified = routeWordsVerified(SECRET, PROJECT, b);
    env.agents.orchestrators!.deliverRouted(LOTH, b, verified);
    asTurn(loth, 'system');
    return verified;
  };
  return { env, disp, loth, drain, ask, route };
}
const EXCEPT = { action: 'hold', scope: 'agents', except: ['w11543'] };

test('w11585: words the hub verified add an exception to a hold in force', async (t) => {
  const s = await heldScene(t);
  assert.equal(s.route('r1111111111', WORDS), true);
  const r = await s.ask(EXCEPT, 'Let the trial worker w11543 run on LothDesktop and keep the hold for everything else');
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /HOLD SET on pc/);
  assert.deepEqual(s.drain()?.except, ['w11543']);
  assert.equal(s.drain()?.scope, 'agents');
  assert.ok(s.env.store.work.get('w11543')!.holdAsk?.set);
});

test('w11585: the person\'s own turn adds an exception to a hold in force', async (t) => {
  const s = await heldScene(t);
  asTurn(s.loth, 'human');
  const r = await s.ask(EXCEPT, WORDS);
  assert.ok(!r.isError, r.text);
  assert.deepEqual(s.drain()?.except, ['w11543']);
});

test('w11585: words the hub verified lift a hold in force', async (t) => {
  const s = await heldScene(t);
  assert.equal(s.route('r1111111111', LIFT_WORDS), true);
  const r = await s.ask({ action: 'lift' }, LIFT_WORDS);
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /LIFT SET on pc/);
  assert.equal(s.drain(), undefined);
});

const forged: [string, (s: Awaited<ReturnType<typeof heldScene>>) => boolean | void][] = [
  ['a message that only claims the quote', (s) => s.route('r1111111111', WORDS, { personWords: undefined, personWordsProof: undefined })],
  ['words without a signature', (s) => s.route('r1111111111', WORDS, { personWordsProof: undefined })],
  ['a made-up signature', (s) => s.route('r1111111111', WORDS, { personWordsProof: { v: 1, at: Date.now(), sig: 'cd'.repeat(32) } })],
  ['a signature for other words', (s) => {
    const personWordsProof = signPersonWordsProof(SECRET, { project: PROJECT, id: 'r1111111111', person: LOTH.userId, at: Date.now(), personWords: 'Good morning to all of you' });
    return s.route('r1111111111', WORDS, { personWordsProof });
  }],
  ['a signature for another project', (s) => s.route('r1111111111', WORDS, {}, 'other')],
  ['a verified message that does not hold the quote', (s) => void s.route('r1111111111', 'How is the trial worker doing today?')],
];
for (const [name, send] of forged) {
  test(`w11585: refused, and nothing changes: ${name}`, async (t) => {
    const s = await heldScene(t);
    assert.ok(!send(s));
    const was = structuredClone(s.drain());
    const r = await s.ask(EXCEPT, WORDS);
    assert.ok(r.isError, r.text);
    assert.match(r.text, /only Lothsahn, in their own words, may change what the hold in force on pc lets through/);
    const d = await s.env.call(s.disp.info, 'hold_machine', { machine: 'pc', ...EXCEPT, words: WORDS, who: 'Lothsahn', work_id: 'w11543' });
    assert.ok(d.isError, d.text);
    assert.deepEqual(s.drain(), was);
    assert.equal(s.env.store.work.get('w11543')!.holdAsk, undefined);
  });
}

test('w11585: a lift on unverified routed words is refused in the routed turn', async (t) => {
  const s = await heldScene(t);
  assert.equal(s.route('r1111111111', LIFT_WORDS, { personWordsProof: undefined }), false);
  const e = s.env.store.readTranscript(s.loth.info.id, 400).findLast((x) => x.kind === 'user');
  assert.ok(e?.kind === 'user' && e.text.startsWith('[routed from All projects r1111111111]'), JSON.stringify(e));
  Object.defineProperty(s.loth, 'turnId', { get: () => e.uuid, configurable: true });
  const r = await s.ask({ action: 'lift' }, LIFT_WORDS);
  assert.ok(r.isError, r.text);
  assert.match(r.text, /may lift the hold on pc/);
  assert.ok(s.drain());
});

test('w11585: an ask that changes nothing is not recorded or spent, and the exception can still be asked', async (t) => {
  const s = await heldScene(t);
  s.route('r1111111111', WORDS);
  const same = await s.ask({ action: 'hold', scope: 'agents' }, 'keep it held as it is');
  assert.match(same.text, /HOLD ALREADY IN FORCE on pc: this ask changes nothing, so nothing is recorded or spent/);
  assert.equal(s.env.store.work.get('w11543')!.holdAsk, undefined);
  const r = await s.ask(EXCEPT, WORDS);
  assert.ok(!r.isError, r.text);
  assert.deepEqual(s.drain()?.except, ['w11543']);
  const again = await s.ask({ ...EXCEPT, except: ['W11543'] }, 'as they said');
  assert.match(again.text, /ALREADY IN FORCE/);
});

test('w11585: verified routed words open no other gate, and expire', async (t) => {
  const s = await heldScene(t);
  s.route('r1111111111', WORDS);
  const note = await s.env.call(s.loth.info, 'update_work', { id: 'w11543', note: 'as they said', words: WORDS });
  assert.ok(!note.isError, note.text);
  assert.ok(!s.env.store.work.get('w11543')!.humanAsked);
  s.loth.info.routedWords![0].at = new Date(Date.now() - 73 * 3_600_000).toISOString();
  assert.ok((await s.ask(EXCEPT, WORDS)).isError);
});

test('w11585: the dispatcher sets an unset hold ask only with the exceptions it names', async (t) => {
  const s = await heldScene(t);
  asTurn(s.disp, 'human');
  assert.ok(!(await s.env.call(s.disp.info, 'hold_machine', { machine: 'pc', action: 'lift' })).isError);
  asTurn(s.disp, 'system');
  const r = await s.ask({ action: 'hold', except: ['w11543'] }, 'as they said');
  assert.match(r.text, /HOLD ASKED, NOT SET.*except=w11543/s);
  const hold = (except?: string[]) => s.env.call(s.disp.info, 'hold_machine', { machine: 'pc', action: 'hold', words: WORDS, who: 'Lothsahn', work_id: 'w11543', ...(except ? { except } : {}) });
  assert.match((await hold(['w11543', 'w5814'])).text, /lets through w11543: pass except=w11543/);
  assert.equal(s.drain(), undefined);
  const ok = await hold(['w11543']);
  assert.ok(!ok.isError, ok.text);
  assert.deepEqual(s.drain()?.except, ['w11543']);
});
