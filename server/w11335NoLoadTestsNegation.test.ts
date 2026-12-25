// w11335: noLoadTests placement distinguishes briefs that forbid load tests ("load-test nothing", "no load tests",
// "never run a load test") from briefs that ask for them (refusing unclear or mixed briefs), and an owner's answer
// ("Allow on BEAST") to the check's [needs you] question records loadTestYes for exactly that request and computer,
// whichever of their chats or tabs they answered in. The worker's runtime guard stays as strict as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barredWorkOf, loadWorkOf, unfitWhy } from '../shared/capacity.ts';
import { workBarsOf } from '../shared/workSettings.ts';
import { answerMessage, ownerAnswerMessage } from '../shared/questionCard.ts';
import type { Requester, WorkItem } from '../shared/types.ts';
import { findLoadTestYes } from './loadTestYes.ts';
import { checkWorkBarsLaunch } from './workBarsGuard.ts';
import { fitOf, type Computer } from './placement.ts';
import { BEN, LOTH, OWNERS, twoComputers } from './orchestratorsTestKit.ts';

const W11309_TITLE = 'Read-only log check on BEAST for w11127: main-loop blocks after the 01:52 UTC restart (commit e8177ee4e)';
const W11309_BRIEF = [
  "Must run ON beast (its daemon log is only readable there). Read-only: change, restart, pause and load-test nothing; no Windows, Defender, registry or service changes; touch none of Ben's other daemons.",
  '',
  "Why: w11127 (BEAST's daemon stalls after every restart) needs two ordinary restarts in which no single line holds the main loop for more than about 5 s.",
  '',
  'From <app_dir>/logs/daemon.log (and its rolled .gz if needed), with read-only commands:',
  '1. The first log line of the new process, its commit, the Listening line, and the log thread line.',
  '2. Every main-loop block line (5 s or more) from 01:52Z to 02:15Z.',
].join('\n');

const beastBox = (): Computer => ({
  id: 'beast',
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents: 6,
  sandboxes: 1,
  maxSandboxes: 3,
  freeSandboxes: 1,
  memUsedBytes: 8 * 1024 ** 3,
  memTotalBytes: 64 * 1024 ** 3,
  editors: 0,
  maxEditors: 2,
  platform: 'win32',
  agentSeats: 2,
  ffuSlotFree: true,
  ...workBarsOf('beast'),
});

type W = Parameters<typeof unfitWhy>[0];
const work = (o: Record<string, unknown>) => ({ needs: 'agent' as const, title: 'check beast logs', brief: '', notes: [], ...o }) as W;

test('w11335: w11309 brief and other briefs that forbid load tests pass noLoadTests placement', () => {
  const fit = { beast: fitOf(beastBox()) };
  const w11309 = work({ title: W11309_TITLE, brief: W11309_BRIEF });
  assert.equal(loadWorkOf(w11309), undefined);
  assert.equal(barredWorkOf(workBarsOf('beast'), w11309, '', 'beast'), undefined);
  assert.equal(unfitWhy(w11309, 'beast', fit), undefined);

  for (const brief of [
    'Read-only: load-test nothing.',
    'Change, restart, pause and load-test nothing on BEAST.',
    'Read-only check: load test nothing here',
    'Run unit tests only; no load tests.',
    'Never run a load test on this machine.',
    'Do not run a load test; read the logs only.',
    "Don't load-test anything.",
    "Mustn't run a load test here.",
    'Do not change, restart, pause, or load-test.',
    'Read-only: no builds, restarts, or load tests.',
    'Avoid load tests and stress tests.',
    'Verify the config without load testing.',
  ]) {
    assert.equal(barredWorkOf(workBarsOf('beast'), work({ brief }), '', 'beast'), undefined, brief);
  }
});

test('w11335: real load-test briefs, unclear briefs, and mixed ban+request briefs are still refused', () => {
  const bars = workBarsOf('beast');
  // Several real load-test briefs
  for (const brief of [
    'Run a load test of the relay for 30 minutes.',
    'Stress test the portal with 200 concurrent clients.',
    'Run a soak test overnight to catch memory leaks.',
    'Run a CPU saturation test across all cores.',
    'Launch a full-core load run on the simulation.',
    'Run cargo bench on the belt solver.',
    'Start a busy-loop on every core to reproduce the stall.',
  ]) {
    assert.equal(barredWorkOf(bars, work({ brief }), '', 'beast')?.key, 'noLoadTests', `real load test: ${brief}`);
  }

  // Unclear or double-negation briefs stay refused: BEAST must never run a load test
  for (const brief of [
    'Load-test nothing but the relay.',
    'Load-test nothing except the portal.',
    'Load-test nothing heavy.',
    'Do not skip the load test.',
    'Do not avoid load tests here.',
    'Not without a load test.',
    'No changes, and run a load test.',
    'Run a load test; nothing else.',
    'Maybe load-test later if needed?',
  ]) {
    assert.equal(barredWorkOf(bars, work({ brief }), '', 'beast')?.key, 'noLoadTests', `unclear/double-neg: ${brief}`);
  }

  // Both a ban and a request for a load test -> refused
  for (const brief of [
    'Read-only: load-test nothing. Also run a load test of the relay.',
    'No load tests on the old build, then run a load test on the new build.',
    'Never run a load test in CI; run a stress test on the relay.',
    'Avoid load tests during startup, then run a soak test overnight.',
  ]) {
    assert.equal(barredWorkOf(bars, work({ brief }), '', 'beast')?.key, 'noLoadTests', `mixed ban+request: ${brief}`);
  }
});

test('w11335: findLoadTestYes accepts the w11309 card question and "Allow on BEAST" answer, for that request and computer only', () => {
  const NOW = Date.parse('2026-12-25T04:00:00Z');
  const AT = '2026-12-25T03:51:47.656Z';
  const ASKED = 'The load-test guard blocked this read-only BEAST log check because its text says "load-test nothing". Allow it on BEAST?';
  const msg = answerMessage({ id: 'w11309', title: W11309_TITLE, needsYou: { question: ASKED, asks: [{ question: ASKED }] } } as unknown as WorkItem, 'Allow on BEAST');
  const ask = (o: { request?: string; machine?: string } = {}) =>
    findLoadTestYes({ request: 'w11309', machine: 'beast', machines: ['beast', 'lothlaptop', 'pc'], quoted: 'Allow on BEAST', messages: [{ at: AT, text: msg }], now: NOW, ...o });

  assert.deepEqual(ask(), { words: 'Allow on BEAST', at: AT });
  assert.ok('refused' in ask({ request: 'w11310' }), 'different request must be refused');
  assert.ok('refused' in ask({ machine: 'lothlaptop' }), 'different computer must be refused');
});

const LOAD_JOB = { title: 'Load test of the relay', brief: 'Run the load test of the relay and report.', needs: 'agent', repo: 'Final-Factory/ff-factory' };

test('w11335: answering the check [needs you] in project chat or portal chat records load_test_yes for that request and computer only', async (t) => {
  const e = await twoComputers(t, { people: OWNERS });
  const disp = e.dispatcher().info;
  const lothProject = e.chat(LOTH);
  const lothPortal = e.o.personalFor(LOTH, true);
  const benProject = e.chat(BEN);

  // Turn on noLoadTests on pc too so we can verify an answer for beast does not open pc
  await e.call(disp, 'machine_settings', { machine: 'pc', setting: 'noLoadTests', value: 'on', why: 'test' });

  const file = async (title = LOAD_JOB.title) => {
    const r = await e.call(lothPortal.info, 'request_work', { ...LOAD_JOB, title });
    assert.ok(!r.isError, r.text);
    return [...e.store.work.values()].at(-1)!.id;
  };
  const start = (id: string, machine = 'beast') =>
    e.call(disp, 'start_agent', { work_id: id, title: 'the load test', prompt: 'Run the load test of the relay.', machine });

  const id1 = await file('Relay load test');
  const id2 = await file('Hub soak test');

  // 1. Both are refused on beast initially
  assert.match((await start(id1, 'beast')).text, /^ERROR: .*beast takes no load tests/);
  assert.match((await start(id2, 'beast')).text, /^ERROR: .*beast takes no load tests/);

  // 2. Dispatcher raises [needs you] for id1 on beast (goes to lothsahn's portal chat)
  const cardQuestion = 'The load-test guard blocked this relay check on BEAST. Allow it on BEAST?';
  const askRes = await e.call(disp, 'decide_work', {
    action: 'ask',
    id: id1,
    note: cardQuestion,
    questions: [{ question: cardQuestion, options: [{ label: 'Allow on BEAST', description: 'Run this one request on BEAST.', recommended: true }, { label: 'Keep off BEAST', description: 'Do not run on BEAST.' }] }],
  });
  assert.ok(!askRes.isError, askRes.text);

  // 3. Lothsahn clicks "Allow on BEAST" on the Waiting tab (which sends to lothsahn's PROJECT chat, not portal chat!)
  const w1 = e.store.work.get(id1)!;
  const cardMsg = answerMessage(w1, 'Allow on BEAST');
  e.store.append(lothProject.info.id, { kind: 'user', text: cardMsg, from: 'human', requestedBy: LOTH });
  lothProject.lastFrom = 'human';

  // 4a. Project orchestrator records the note answering [needs you] -> auto-records loadTestYes for id1 on beast!
  const ansRes = await e.call(lothProject.info, 'update_work', { id: id1, note: 'Lothsahn answered "Allow on BEAST".' });
  assert.ok(!ansRes.isError, ansRes.text);
  assert.equal(e.store.work.get(id1)!.loadTestYes?.machine, 'beast');
  assert.equal(e.store.work.get(id1)!.loadTestYes?.words, 'Allow on BEAST');

  // 4b. Portal orchestrator calling update_work load_test_yes also finds lothsahn's answer from project chat (idempotent!)
  const explicitRes = await e.call(lothPortal.info, 'update_work', { id: id1, load_test_yes: 'beast', words: 'Allow on BEAST' });
  assert.ok(!explicitRes.isError, explicitRes.text);

  // 5. id1 is STILL refused on pc, id2 is STILL refused on beast, and id1 can now start on beast!
  assert.match((await start(id1, 'pc')).text, /^ERROR: .*pc takes no load tests/, 'answer for beast must not open pc');
  assert.match((await start(id2, 'beast')).text, /^ERROR: .*beast takes no load tests/, 'answer for id1 must not open id2');
  assert.ok(!(await start(id1, 'beast')).isError, 'id1 should start on beast');

  // 6. Ben answers id2's [needs you] in Ben's chat via ownerAnswerMessage -> records loadTestYes for id2 on beast
  const q2 = 'The load-test guard blocked this hub soak check on BEAST. Allow it on BEAST?';
  const ask2 = await e.call(disp, 'decide_work', {
    action: 'ask',
    id: id2,
    note: q2,
    questions: [{ question: q2, options: [{ label: 'Allow on BEAST', description: 'Run this one request on BEAST.', recommended: true }, { label: 'Keep off BEAST', description: 'Do not run on BEAST.' }] }],
  });
  assert.ok(!ask2.isError, ask2.text);
  const w2 = e.store.work.get(id2)!;
  e.store.append(benProject.info.id, { kind: 'user', text: ownerAnswerMessage(w2, 'Allow on BEAST', ['Lothsahn']), from: 'human', requestedBy: BEN });
  benProject.lastFrom = 'human';
  const benAns = await e.call(benProject.info, 'update_work', { id: id2, note: 'Ben answered "Allow on BEAST" for Lothsahn.' });
  assert.ok(!benAns.isError, benAns.text);
  assert.equal(e.store.work.get(id2)!.loadTestYes?.machine, 'beast');
  assert.equal(e.store.work.get(id2)!.loadTestYes?.by, 'Ben');
  assert.ok(!(await start(id2, 'beast')).isError, 'id2 should start on beast after Ben answered');

  // 7. Runtime command guard stays just as strict after the yes
  assert.match(checkWorkBarsLaunch('ffu.exe --uncapped --seconds 30', { workBars: () => workBarsOf('beast') }) ?? '', /noLoadTests ON/);
  assert.match(checkWorkBarsLaunch('cargo bench -p ffu-sim', { workBars: () => workBarsOf('beast') }) ?? '', /noLoadTests ON/);
});

test('w11335: cross-chat take-back still blocks load_test_yes, and a refusal on a card records nothing', async (t) => {
  const e = await twoComputers(t, { people: OWNERS });
  const disp = e.dispatcher().info;
  const lothProject = e.chat(LOTH);
  const lothPortal = e.o.personalFor(LOTH, true);

  const r = await e.call(lothPortal.info, 'request_work', LOAD_JOB);
  assert.ok(!r.isError, r.text);
  const id = [...e.store.work.values()].at(-1)!.id;

  const q = 'The load-test guard blocked this relay check on BEAST. Allow it on BEAST?';
  const askRes = await e.call(disp, 'decide_work', {
    action: 'ask',
    id,
    note: q,
    questions: [{ question: q, options: [{ label: 'Allow on BEAST', description: 'Run this one request on BEAST.', recommended: true }, { label: 'Keep off BEAST', description: 'Do not run on BEAST.' }] }],
  });
  assert.ok(!askRes.isError, askRes.text);
  const w = e.store.work.get(id)!;
  const cardBeforeAnswer = structuredClone(w);

  // Answering "Keep off BEAST" records no loadTestYes
  e.store.append(lothProject.info.id, { kind: 'user', text: answerMessage(cardBeforeAnswer, 'Keep off BEAST'), from: 'human', requestedBy: LOTH });
  lothProject.lastFrom = 'human';
  const noRes = await e.call(lothProject.info, 'update_work', { id, note: 'Lothsahn answered "Keep off BEAST".' });
  assert.ok(!noRes.isError, noRes.text);
  assert.equal(e.store.work.get(id)!.loadTestYes, undefined);

  // Saying yes in project chat, then taking it back in portal chat, still refuses load_test_yes
  await new Promise((res) => setTimeout(res, 5));
  e.store.append(lothProject.info.id, { kind: 'user', text: answerMessage(cardBeforeAnswer, 'Allow on BEAST'), from: 'human', requestedBy: LOTH });
  await new Promise((res) => setTimeout(res, 5));
  e.store.append(lothPortal.info.id, { kind: 'user', text: `Actually don't run ${id} on BEAST`, from: 'human', requestedBy: LOTH });
  const rec = await e.call(lothPortal.info, 'update_work', { id, load_test_yes: 'beast', words: 'Allow on BEAST' });
  assert.match(rec.text, /^ERROR: .*a later message of theirs/);
  assert.equal(e.store.work.get(id)!.loadTestYes, undefined);
});

test('w11335: w11309 brief starts on beast without needing a yes', async (t) => {
  const e = await twoComputers(t, { people: OWNERS });
  const disp = e.dispatcher().info;
  const lothPortal = e.o.personalFor(LOTH, true);
  const r = await e.call(lothPortal.info, 'request_work', { title: W11309_TITLE, brief: W11309_BRIEF, needs: 'agent', repo: 'Final-Factory/ff-factory' });
  assert.ok(!r.isError, r.text);
  const id = [...e.store.work.values()].at(-1)!.id;
  const started = await e.call(disp, 'start_agent', { work_id: id, title: 'Read-only log check on BEAST for w11127', prompt: W11309_BRIEF, machine: 'beast' });
  assert.ok(!started.isError, started.text);
  assert.equal(e.store.work.get(id)!.loadTestYes, undefined, 'no load_test_yes needed for a read-only brief');
});
