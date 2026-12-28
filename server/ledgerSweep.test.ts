import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { SessionManager, setQueryForTesting, type QueuedSend } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { LedgerSweep, handledAfterAutoClose } from './ledgerSweep.ts';
import { handedAway, handedOnTo, plainHandOverTo } from './ledgerRules.ts';
import type { PrRecord } from './ledgerRules.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, TranscriptEvent, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { workLiveAll } from '../shared/workState.ts';
import { doneOf } from './work.ts';
import { mayErase } from './saidDone.ts';
import { FINDING_CHARS, recordFinding } from './findings.ts';
import { useFakeVault } from './testVault.ts';
import { takeCellNumbers } from './portalNumbers.ts';
import { usedTwice } from './requestNumbers.ts';
import { setupOnMachine } from './orchestratorsTestKit.ts';
import { W1829_AT, W1829_MERGES, W1829_PORTAL, W1829_PRS, W1829_REQUEST, W1829_WORKER } from './ledgerSweep.fixtures.ts';

// Every Claude process runs on a vault token (w1078): these tests start orchestrators, workers or standing agents.
useFakeVault();

/**
 * The ledger cleanup (docs/orchestrators.md, "Ledger cleanup") on a real Agents with the scripted fake SDK: pull requests
 * linked to requests and closing them when they merge (w304), and the scheduled sweep's finished, cut-off, stalled and
 * superseded requests (w306). gh and the account meters are stood in for.
 */

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner' },
  { ...LOTH, role: 'member' },
];
const NOW = Date.parse('2026-10-03T12:00:00.000Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const REPO = 'Final-Factory/FinalFactory';
const APP = 'Final-Factory/ff-factory';

async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }, ledger: Config['ledger'] = {}, now = NOW) {
  const dir = tmpDir('ffsb-ledger-');
  const cfg = {
    // w11569: the clean-up's own cards, as their person gets them; the review before that has its own tests.
    cardReview: 'log',
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    ledger,
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  const o = agents.orchestrators;
  const world = { prs: [] as PrRecord[] | undefined, clear: true as boolean | undefined, resumed: [] as { id: string; text: string }[], view: undefined as ((number: number) => PrRecord | undefined) | undefined, viewed: [] as number[], portal: undefined as string | undefined, daemons: [] as { id: string; sha?: string }[], ancestors: new Set<string>() };
  const sweep = new LedgerSweep({
    cfg,
    store,
    orchestrators: o,
    repos: async () => [REPO],
    prs: async () => world.prs,
    viewPr: async (_repo, number) => {
      world.viewed.push(number);
      return world.view?.(number);
    },
    resume: (id, text) => void world.resumed.push({ id, text }),
    limitsClear: () => world.clear,
    appRepo: async () => APP,
    portalSha: () => world.portal,
    daemons: () => world.daemons,
    contains: async (sha, head) => world.ancestors.has(`${sha}:${head}`),
    now: () => now,
  });
  t.after(async () => {
    sweep.close();
    o.close();
    agents.close(); // w6152: Agents' timers stop before the folder goes (w5915: a release pass wrote into a removed transcript, ENOENT).
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });
  const request = (id: string, over: Partial<WorkItem> = {}): WorkItem => {
    const w = {
      id,
      title: `Fix ${id}`,
      brief: 'Make it work.',
      priority: 'normal',
      keys: [],
      requestedBy: BEN,
      requesters: [BEN],
      humanAsked: true,
      status: 'active',
      createdAt: ago(72),
      updatedAt: ago(70),
      sessionIds: [],
      overlaps: [],
      asks: 0,
      log: [],
      ...over,
    } as WorkItem;
    store.putWork(w);
    return w;
  };
  const worker = (id: string, over: Partial<SessionInfo> = {}): SessionInfo => {
    const s = { id, kind: 'worker', title: `Worker ${id}`, status: 'idle', permissionMode: 'bypassPermissions', createdAt: ago(72), lastActivityAt: ago(60), turns: 3, costUsd: 1, pendingPermissions: [], requestedBy: BEN, ...over } as SessionInfo;
    store.putSession(s);
    return s;
  };
  const pr = (number: number, over: Partial<PrRecord> = {}): PrRecord => ({
    repo: REPO,
    number,
    url: `https://github.com/${REPO}/pull/${number}`,
    title: `PR ${number}`,
    body: '',
    head: `sandbox/x${number}`,
    base: 'develop',
    state: 'merged',
    createdAt: ago(50),
    mergedAt: ago(40),
    sha: `${String(number).padStart(2, '0')}`.repeat(20),
    ...over,
  });
  let seq = 1000;
  /** A worker ran `gh pr create` at `at` and it printed this PR's URL. */
  const opened = (sessionId: string, number: number, at: string) => {
    const file = path.join(dir, 'transcripts', `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const id = `tu${seq}`;
    const lines = [
      { seq: seq++, t: at, kind: 'tool_use', toolUseId: id, name: 'Bash', input: { command: 'gh pr create --base develop --fill' } },
      { seq: seq++, t: at, kind: 'tool_result', toolUseId: id, isError: false, text: `https://github.com/${REPO}/pull/${number}` },
    ];
    fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  const heard = (who: Requester = BEN) => store.readTranscript(o.personalFor(who).info.id).filter((e): e is Extract<TranscriptEvent, { kind: 'user' | 'system' }> => ((e.kind === 'user' && e.from === 'system') || e.kind === 'system') && e.text.startsWith('[ledger cleanup]'));
  const get = (id: string) => o.requireWork(id);
  return { dir, cfg, store, sessions, agents, o, sweep, world, request, worker, pr, opened, heard, get };
}

test('one linked PR merged closes the request (its worker said DONE), logs how, starts nothing, and its person hears one line', async (t) => {
  const { request, worker, pr, world, sweep, get, heard, store } = setup(t);
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastResult: 'The belts are fixed; PR #11 is up.\nDONE: w1' });
  world.prs = [pr(11, { body: 'Fix the belts\n\nRequest: w1' })];
  assert.deepEqual(await sweep.checkPrs(), ['w1']);
  const w = get('w1');
  assert.equal(w.status, 'done');
  assert.deepEqual([w.autoClosed?.how, w.autoClosed?.pr], ['prs', 11]);
  assert.match(w.autoClosed!.text, /^merged as #11 \(1111111111\d\d\) on 2026-10-0\d$/);
  assert.match(w.log.at(-1)!, /closed automatically by the ledger cleanup: merged as #11/);
  assert.deepEqual(w.prs?.map((p) => [p.number, p.state]), [[11, 'merged']]);
  await until('the person hears', () => heard().length === 1);
  assert.match(heard()[0].text, /^\[ledger cleanup\] closed as done 1: w1 "Fix w1" \(merged as #11/);
  assert.equal([...store.sessions.values()].filter((s) => s.kind === 'worker').length, 1, 'no worker was started');
  assert.deepEqual(await sweep.checkPrs(), [], 'closed once');
});

test('w11771: the merged pull request of a group is linked to every member and closes only those its worker reported done', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  const group = { id: 'g1', state: 'started' as const, members: ['w1', 'w2', 'w3'], lead: 'w1', why: 'one panel', repo: REPO, at: ago(60), by: 'dispatcher' };
  const s = worker('s1', { lastResult: 'w1 and w2 are verified; w3 is not.\nDONE: w1\nDONE: w2\nw3: still open: its test' });
  for (const id of ['w1', 'w2', 'w3']) request(id, { group, sessionIds: [s.id] });
  world.prs = [pr(11, { body: 'Three splitter fixes\n\nRequest: w1\nRequest: w2\nRequest: w3' })];
  assert.deepEqual((await sweep.checkPrs()).sort(), ['w1', 'w2']);
  assert.deepEqual(['w1', 'w2', 'w3'].map((id) => [get(id).status === 'done', get(id).prs?.[0]?.number]), [[true, 11], [true, 11], [false, 11]]);
});

test('a PR is linked when the request’s own worker opened it (its gh pr create) after the request was filed, not when a report merely mentions it', async (t) => {
  const { request, worker, pr, world, sweep, get, opened } = setup(t);
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastResult: `Related: https://github.com/${REPO}/pull/5 and the plan.\nDONE: w1` });
  opened('s1', 6, ago(50));
  world.prs = [pr(5, { head: 'sandbox/alpha', createdAt: ago(60), mergedAt: ago(55) }), pr(6, { head: 'sandbox/alpha', createdAt: ago(50) })];
  await sweep.checkPrs();
  assert.deepEqual(get('w1').prs?.map((p) => [p.number, p.via]), [[6, 'worker']]);
  assert.equal(get('w1').status, 'done');
});

test('related ids, a PR number in the brief and a merge from before the request was filed never link or close it (w339 and #988)', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  request('w339', { createdAt: ago(10), updatedAt: ago(1), sessionIds: ['s1'], relatedIds: ['PR 988', 'w292'], keys: ['pr:988'], brief: 'Follow-up to #988, the earlier bay tier.' });
  worker('s1', { status: 'running', lastResult: `The earlier PR https://github.com/${REPO}/pull/988 is the base.` });
  world.prs = [pr(988, { head: 'sandbox/bay', createdAt: ago(40), mergedAt: ago(30) })];
  assert.deepEqual(await sweep.checkPrs(), []);
  await sweep.run();
  assert.equal(get('w339').status, 'active');
  assert.equal(get('w339').prs, undefined);
  // not running any more: still no link, so the PR rule closes nothing
  worker('s1', { status: 'idle', lastActivityAt: ago(1), lastResult: 'Working on it.' });
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(get('w339').status, 'active');
});

test('a worker that does two requests in sequence: each PR goes to the request the worker was on, never the other', async (t) => {
  const { request, worker, pr, world, sweep, get, opened } = setup(t);
  request('w314', { createdAt: ago(60), updatedAt: ago(20), sessionIds: ['s1'] });
  request('w324', { createdAt: ago(30), updatedAt: ago(1), sessionIds: ['s1'] });
  worker('s1', { lastActivityAt: ago(1), lastResult: 'Both are merged.\nDONE: w314\nDONE: w324' });
  opened('s1', 985, ago(50));
  opened('s1', 1005, ago(20));
  world.prs = [pr(985, { head: 'sandbox/shared', createdAt: ago(50), mergedAt: ago(45) }), pr(1005, { head: 'sandbox/shared', createdAt: ago(20), mergedAt: ago(15) })];
  await sweep.checkPrs();
  assert.deepEqual(get('w314').prs?.map((p) => p.number), [985]);
  assert.deepEqual(get('w324').prs?.map((p) => p.number), [1005]);
  assert.equal(get('w314').autoClosed?.pr, 985);
  assert.equal(get('w324').autoClosed?.pr, 1005);
});

test('today’s automatic closes are checked again: a close whose PR no longer qualifies is reopened with its wrong link dropped, a sound one stays', async (t) => {
  const { request, worker, pr, world, sweep, get, heard } = setup(t);
  const closedBy = (number: number) => ({ at: ago(3), how: 'prs' as const, pr: number, sha: 'a'.repeat(40), text: `merged as #${number} (aaaaaaaaaaaa) on 2026-10-03` });
  request('w339', { status: 'done', createdAt: ago(10), updatedAt: ago(3), sessionIds: ['s1'], autoClosed: closedBy(988), outcome: 'closed automatically: merged as #988', prs: [{ repo: REPO, number: 988, state: 'merged' }] });
  worker('s1', { status: 'running', lastActivityAt: ago(1) });
  request('w2', { status: 'done', createdAt: ago(40), updatedAt: ago(3), sessionIds: ['s2'], autoClosed: closedBy(50), outcome: 'closed automatically: merged as #50', prs: [{ repo: REPO, number: 50, state: 'merged' }] });
  worker('s2', { lastActivityAt: ago(5) });
  request('w3', { status: 'done', createdAt: ago(40), updatedAt: ago(3), autoClosed: closedBy(60), outcome: 'closed automatically: merged as #60', prs: [{ repo: REPO, number: 60, state: 'merged', via: 'line' }] });
  world.prs = [pr(988, { createdAt: ago(40), mergedAt: ago(30) }), pr(50, { body: 'Request: w2', createdAt: ago(35), mergedAt: ago(30) }), pr(60, { body: 'Request: w3', createdAt: ago(35), mergedAt: ago(30) })];
  await sweep.run();
  const w = get('w339');
  assert.equal(w.status, 'active', 'reopened, its worker is on it');
  assert.equal(w.autoClosed, undefined);
  assert.equal(w.outcome, undefined);
  assert.deepEqual(w.prs, []);
  assert.match(w.log.join('\n'), /reopened by the ledger cleanup: PR #988 is not this request's by the strict link rules/);
  assert.equal(get('w2').status, 'done');
  assert.equal(get('w3').status, 'done');
  await until('the person hears', () => heard().length >= 1);
  assert.match(heard().map((e) => e.text).join('\n'), /w339 .*reopened: PR #988 is not this request's/);
  await sweep.run();
  assert.equal(get('w339').status, 'active', 'and it stays open');
});

test('w340: the w50 and w312 shapes are reopened at the first pass after a start, and the server log says so', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.map(String).join(' ')));
  const closedBy = (number: number) => ({ at: ago(4), how: 'prs' as const, pr: number, sha: 'b'.repeat(40), text: `merged as #${number} (bbbbbbbbbbbb) on 2026-10-04` });
  // w50: an old request, closed on a PR opened days after by someone else, with no Request: line.
  request('w50', { status: 'done', createdAt: ago(24 * 5), updatedAt: ago(4), autoClosed: closedBy(1002), outcome: 'closed automatically: merged as #1002', prs: [{ repo: REPO, number: 1002, state: 'merged' }] });
  // w312: a fetch request whose worker merged FFBox's PR #991 (an ffbox/ branch) but did not open it.
  request('w312', { status: 'done', createdAt: ago(8), updatedAt: ago(4), sessionIds: ['s9'], autoClosed: closedBy(991), outcome: 'closed automatically: merged as #991', prs: [{ repo: REPO, number: 984, state: 'merged' }, { repo: REPO, number: 991, state: 'merged' }] });
  worker('s9', { lastActivityAt: ago(5) });
  world.prs = [
    pr(1002, { head: 'ffbox-f/altd-desync', createdAt: ago(6), mergedAt: ago(5) }),
    pr(984, { head: 'w297-desync-fix', createdAt: ago(7), mergedAt: ago(6) }),
    pr(991, { head: 'ffbox/desync-report-hauler-departure-d627t1-7ecb12b4', createdAt: ago(7), mergedAt: ago(6) }),
  ];
  await sweep.checkPrs();
  assert.deepEqual([get('w50').status, get('w312').status], ['new', 'active']);
  assert.equal(get('w312').autoClosed, undefined);
  assert.equal(get('w50').outcome, undefined);
  assert.ok(lines.some((l) => /^ledger cleanup: reopened w312 \(active\): PR #991 is not this request's/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^ledger cleanup: reopened w50 \(new\): PR #1002/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^ledger cleanup: rechecked 2 automatic close\(s\) from the last 14 days; reopened 2$/.test(l)), lines.join('\n'));
  // Later passes with nothing to reopen stay quiet.
  const n = lines.length;
  await sweep.checkPrs();
  assert.equal(lines.filter((l) => l.startsWith('ledger cleanup:')).length, lines.slice(0, n).filter((l) => l.startsWith('ledger cleanup:')).length);
});

test('two PRs, one merged: the request stays open and the log says why, once', async (t) => {
  const { request, worker, pr, world, sweep, get, heard } = setup(t);
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastResult: 'Both PRs are up; each merges on green.\nDONE: w1' });
  world.prs = [pr(11, { body: 'Request: w1' }), pr(12, { body: 'Request: w1', state: 'open', mergedAt: undefined })];
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(get('w1').status, 'active');
  assert.deepEqual(get('w1').prs?.map((p) => [p.number, p.state]), [[11, 'merged'], [12, 'open']]);
  assert.equal(get('w1').log.filter((l) => /PR #11 merged; still open: PR #12 is open/.test(l)).length, 1);
  await sweep.checkPrs();
  assert.equal(get('w1').log.filter((l) => /still open/.test(l)).length, 1, 'noted once');
  world.prs = [pr(11, { body: 'Request: w1' }), pr(12, { body: 'Request: w1', mergedAt: ago(1) })];
  assert.deepEqual(await sweep.checkPrs(), ['w1']);
  assert.equal(get('w1').autoClosed?.pr, 12, 'the last merge');
});

test('a release stays open after its PR merges; a step after the merge, a plan of PRs and a worker saying more keep a request open too', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  request('w1', { title: 'Release 0.50.0.60', brief: 'Use /ff-agents:ci-release.', sessionIds: ['s1'] });
  request('w2', { brief: 'Fix it, then run a 2-peer check after the merge.', sessionIds: ['s2'] });
  request('w3', { brief: 'PR1 data, PR2 presentation.', sessionIds: ['s3'] });
  request('w4', { sessionIds: ['s4'] });
  for (const n of [1, 2, 3, 4]) worker(`s${n}`, n === 4 ? { lastResult: 'The first half is merged. The second PR is next.' } : {});
  world.prs = [1, 2, 3, 4].map((n) => pr(20 + n, { body: `Request: w${n}` }));
  assert.deepEqual(await sweep.checkPrs(), []);
  for (const n of [1, 2, 3, 4]) assert.equal(get(`w${n}`).status, 'active', `w${n} stays open`);
  assert.match(get('w1').log.join('\n'), /PR #21 merged; still open: a release ends when the build is live and the patch notes are posted/);
  assert.match(get('w2').log.join('\n'), /still open: its brief asks for a step after the merge/);
  assert.match(get('w3').log.join('\n'), /still open: its brief plans more than one PR/);
  assert.match(get('w4').log.join('\n'), /more is coming/);
});

test('a release closes once its worker reports it live with the notes posted (the full cleanup)', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  request('w1', { title: 'Release 0.50.0.60', brief: 'Use /ff-agents:ci-release.', sessionIds: ['s1'] });
  worker('s1', { lastResult: 'Release 0.50.0.60 is live on development.', lastActivityAt: ago(2) });
  world.prs = [pr(21, { body: 'Request: w1' })];
  await sweep.run();
  assert.equal(get('w1').status, 'active', 'merged, but the notes are not posted');
  worker('s1', { lastActivityAt: ago(2), lastResult: 'Release 0.50.0.60 is live on development. Notes posted: https://discord.com/channels/530867164866150410/1069745561672106015/1290000000000000001. Done.\nDONE: w1' });
  await sweep.run();
  assert.equal(get('w1').status, 'done');
  assert.ok(['prs', 'report'].includes(get('w1').autoClosed!.how));
});

test('a PR closed without merging keeps the request open, notes it once, and tells its person when no other PR is open', async (t) => {
  const { request, worker, pr, world, sweep, get, heard } = setup(t);
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastActivityAt: ago(1) });
  world.prs = [pr(30, { body: 'Request: w1', state: 'closed', mergedAt: undefined, closedAt: ago(2) })];
  await sweep.checkPrs();
  assert.equal(get('w1').status, 'active');
  assert.equal(get('w1').log.filter((l) => /PR #30 was closed without merging/.test(l)).length, 1);
  await until('the person hears', () => heard().length === 1);
  assert.match(heard()[0].text, /for your attention 1: w1 .*PR #30 was closed without merging; the request stays open/);
  await sweep.checkPrs();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(heard().length, 1, 'told once');
  request('w2', { sessionIds: ['s2'] });
  worker('s2', { lastActivityAt: ago(1) });
  world.prs = [pr(31, { body: 'Request: w2', state: 'closed', mergedAt: undefined, closedAt: ago(2) }), pr(32, { body: 'Request: w2', state: 'open', mergedAt: undefined })];
  await sweep.checkPrs();
  assert.match(get('w2').log.join('\n'), /PR #31 was closed without merging; PR #32 is still open/);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(heard().length, 1, 'another PR is open: nothing more to say to the person');
});

test('a request with a running worker is never touched, merged PR or not, quiet or not', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { status: 'running', lastActivityAt: ago(100), lastResult: 'All done.' });
  request('w2', { sessionIds: ['s2'], updatedAt: ago(100) });
  worker('s2', { status: 'waiting_permission', lastActivityAt: ago(100) });
  world.prs = [pr(11, { body: 'Request: w1' })];
  await sweep.run();
  assert.equal(get('w1').status, 'active');
  assert.equal(get('w1').prs, undefined, 'not even linked');
  assert.equal(get('w2').status, 'active');
});

test('finished but unclosed (w1870): a report that plainly says delivered gets its worker asked for its DONE, once a day, never a close; with a DONE it closes; more, or nothing clear, neither', async (t) => {
  const { request, worker, sweep, get, world } = setup(t);
  for (const [id, text] of [['w1', 'All done. The copy is in Screenshots.'], ['w2', 'Done with step one. Next steps: the second part.'], ['w3', 'I found three causes of the belt bug.'], ['w5', 'All done. The copy is in Screenshots.\nDONE: w5']] as const) {
    request(id, { sessionIds: [`s-${id}`], updatedAt: ago(5) });
    worker(`s-${id}`, { lastResult: text, lastActivityAt: ago(5) });
  }
  request('w4', { sessionIds: ['s-w4'], updatedAt: ago(0.2) });
  worker('s-w4', { lastResult: 'All done.', lastActivityAt: ago(0.2) });
  await sweep.run();
  assert.equal(get('w1').status, 'active', 'a report that reads as delivered is not a DONE');
  assert.deepEqual(world.resumed.map((r) => r.id), ['s-w1']);
  assert.match(world.resumed[0].text, /^\[ledger cleanup\] Is w1 "Fix w1" done\? Your last report on it reads as finished but has no `DONE: w1` line/);
  assert.match(get('w1').log.at(-1)!, /ledger cleanup asked worker s-w1 whether it is done, instead of closing it \(w1870\)/);
  await sweep.run();
  assert.equal(world.resumed.length, 1, 'asked once a day');
  assert.equal(get('w5').status, 'done');
  assert.equal(get('w5').autoClosed?.how, 'report');
  assert.match(get('w5').outcome!, /final report says it is delivered/);
  assert.equal(get('w2').status, 'active');
  assert.equal(get('w3').status, 'active', 'not 24 hours quiet yet');
  assert.equal(get('w4').status, 'active', 'the report is minutes old: the person may still be talking to it');
});

test('cut off by a limit: resumed once when the account has room, else stalled with the reason; a second cut-off stalls', async (t) => {
  const { request, worker, world, sweep, get, store } = setup(t);
  request('w1', { sessionIds: ['s1'], updatedAt: ago(8) });
  worker('s1', { status: 'stopped', statusDetail: 'You hit your usage limit · resets 3pm', lastActivityAt: ago(8) });
  world.clear = true;
  await sweep.run();
  assert.equal(get('w1').status, 'active');
  assert.deepEqual(world.resumed.map((r) => r.id), ['s1']);
  assert.match(world.resumed[0].text, /cut off \(stopped on a usage or rate limit/);
  assert.ok(get('w1').resumedBy?.s1);
  assert.match(get('w1').log.join('\n'), /resumed worker s1 once/);
  // cut off again: never a second resume.
  store.putSession({ ...store.sessions.get('s1')!, status: 'stopped', statusDetail: 'usage limit again', lastActivityAt: ago(7) });
  await sweep.run();
  assert.equal(world.resumed.length, 1);
  assert.equal(get('w1').status, 'stalled');
  assert.match(get('w1').stalled!.reason, /resumed it once already/);

  request('w2', { sessionIds: ['s2'], updatedAt: ago(8) });
  worker('s2', { status: 'stopped', statusDetail: 'weekly limit reached', lastActivityAt: ago(8) });
  world.clear = false;
  await sweep.run();
  assert.equal(get('w2').status, 'stalled');
  assert.equal(get('w2').stalled?.kind, 'cut-off');
  assert.match(get('w2').stalled!.reason, /limit has not reset yet/);
  assert.equal(world.resumed.length, 1);
  request('w3', { sessionIds: ['s3'], updatedAt: ago(8) });
  worker('s3', { status: 'stopped', statusDetail: 'weekly limit reached', lastActivityAt: ago(8) });
  world.clear = undefined;
  await sweep.run();
  assert.match(get('w3').stalled!.reason, /whether the limit has reset is unknown/);
});

test('cut off by a restart is resumed once; by a refused tool, escalated (w1870): it would be refused again', async (t) => {
  const { request, worker, world, sweep, get } = setup(t);
  request('w1', { sessionIds: ['s1'], updatedAt: ago(8) });
  worker('s1', { status: 'stopped', turnOpenSince: ago(8), lastActivityAt: ago(8) });
  request('w2', { sessionIds: ['s2'], updatedAt: ago(8) });
  worker('s2', { status: 'error', statusDetail: 'Permission denied by the guard: a push to master', lastActivityAt: ago(8) });
  await sweep.run();
  assert.deepEqual(world.resumed.map((r) => r.id), ['s1']);
  assert.equal(get('w1').status, 'active');
  assert.equal(get('w2').status, 'question');
  assert.equal(get('w2').flag?.kind, 'error');
  assert.match(get('w2').flag!.text, /refused tool.*refused again/);
});

test('stalled: no worker running and 24 hours quiet; never closed, and not for what waits on a person', async (t) => {
  const { request, worker, sweep, get } = setup(t);
  request('w1', { status: 'new', updatedAt: ago(30) });
  request('w2', { status: 'queued', updatedAt: ago(2) });
  request('w3', { status: 'question', updatedAt: ago(100), question: { text: 'Co-op?', at: ago(100) } });
  request('w4', { status: 'new', updatedAt: ago(100), approval: { state: 'pending' } });
  request('w5', { sessionIds: ['s5'], updatedAt: ago(40) });
  worker('s5', { status: 'stopped', lastActivityAt: ago(40), lastResult: 'I looked into the splitter and found a likely cause.' });
  await sweep.run();
  assert.equal(get('w1').status, 'stalled');
  assert.equal(get('w1').stalled?.kind, 'idle');
  assert.match(get('w1').stalled!.reason, /no worker running and no activity for 30 hours; no worker ever started/);
  assert.equal(get('w2').status, 'queued', 'only 2 hours quiet');
  assert.equal(get('w3').status, 'question');
  assert.equal(get('w4').status, 'new');
  assert.equal(get('w5').status, 'stalled');
  assert.equal(get('w5').stalled?.kind, 'unsure', 'its last report does not say it is done');
  assert.ok(['stalled'].includes(get('w1').status) && get('w1').outcome === undefined, 'stalling closes nothing');
});

test('superseded: an old release request after a newer release finished is stalled with the newer one named, not closed', async (t) => {
  const { request, sweep, get } = setup(t);
  request('w1', { title: 'Release 0.50.0.50', brief: '/ff-agents:ci-release', status: 'new', createdAt: ago(300), updatedAt: ago(290) });
  request('w2', { title: 'Release 0.50.0.58', brief: '/ff-agents:ci-release', status: 'done', createdAt: ago(100), updatedAt: ago(90) });
  await sweep.run();
  assert.equal(get('w1').status, 'stalled');
  assert.deepEqual([get('w1').stalled?.kind, get('w1').stalled?.by], ['superseded', 'w2']);
  assert.match(get('w1').stalled!.reason, /^probably superseded by w2/);
});

test('w11219: a finished audit does not supersede the fixes it found, queued fixes are not stalled as idle, and a later request that did the same work still supersedes', async (t) => {
  // On the real clock, which the orchestrators read too: a finished request leaves their overlap pool after 48 hours.
  const now = Date.now();
  const past = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const { request, sweep, get } = setup(t, {}, now);
  request('w10349', { title: "w10328 audit, combat and enemies: check FF1's fixed bugs against FFU (investigation only)", status: 'done', keys: ['work:w10328'], createdAt: past(38), updatedAt: past(12) });
  request('w10352', { title: "w10328 audit, UI panels and text: check FF1's fixed bugs against FFU (investigation only)", status: 'done', keys: ['work:w10328'], createdAt: past(38), updatedAt: past(25) });
  request('w10681', { title: "FFU: the Spawner Chest's item picker does not list the enemy ships", brief: 'Found by w10349 (combat part of w10328), row CB-0032.', status: 'queued', relatedIds: ['w10349'], keys: ['work:w10349', 'work:w10328'], createdAt: past(28), updatedAt: past(28) });
  request('w10786', { title: 'FFU: the landing zone panel does not list the stations that dock there or say why one cannot', brief: "From w10352 (audit of FF1's fixed UI bugs against FFU), row UI-0223.", status: 'queued', relatedIds: ['w10352'], keys: ['work:w10352'], createdAt: past(25), updatedAt: past(25) });
  request('w20', { title: 'Belts drop items at a corner', status: 'queued', keys: ['branch:corner-belts'], createdAt: past(60), updatedAt: past(50) });
  request('w21', { title: 'Corner belts lose their load', status: 'done', keys: ['branch:corner-belts'], createdAt: past(40), updatedAt: past(5) });
  await sweep.run();
  assert.deepEqual([get('w10681').status, get('w10786').status], ['queued', 'queued']);
  assert.deepEqual([get('w20').status, get('w20').stalled?.kind, get('w20').stalled?.by], ['stalled', 'superseded', 'w21']);
});

test('a stalled request is its person’s: a note revives it, close ends it, and the cleanup does not touch it again', async (t) => {
  const { request, sweep, get, o } = setup(t);
  request('w1', { status: 'new', updatedAt: ago(30) });
  request('w2', { status: 'new', updatedAt: ago(30) });
  await sweep.run();
  assert.equal(get('w1').status, 'stalled');
  const chat = o.personalFor(BEN);
  chat.lastFrom = 'human';
  assert.match(o.update(chat, { id: 'w1', note: 'Still wanted: please carry on.' }), /revived from stalled/);
  assert.equal(get('w1').status, 'new');
  assert.equal(get('w1').stalled, undefined);
  assert.match(o.update(chat, { id: 'w2', close: 'cancelled', note: 'No longer needed.' }), /w2 is cancelled/);
  assert.equal(get('w2').status, 'cancelled');
  const log = get('w1').log.length;
  await sweep.run();
  assert.equal(get('w1').status, 'new', 'revived: its quiet clock restarted');
  assert.equal(get('w1').log.length, log);
});

test('nothing changed: no message, no log line, and the first run lists what stayed open; later ones stay silent', async (t) => {
  const { request, worker, pr, world, sweep, get, heard } = setup(t);
  request('w1', { title: 'Release 0.50.0.60', brief: 'Use /ff-agents:ci-release.', sessionIds: ['s1'] });
  worker('s1', { lastResult: 'Release PR merged; building.' });
  world.prs = [pr(21, { body: 'Request: w1' })];
  request('w2', { status: 'queued', updatedAt: ago(1) });
  await sweep.run();
  await until('the first run tells what stayed open', () => heard().length === 1);
  assert.match(heard()[0].text, /stayed open 1: w1 .*release ends when the build is live/);
  const logLen = get('w1').log.length;
  assert.match(await sweep.run(), /left open with a reason/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(heard().length, 1, 'the second run says nothing');
  assert.equal(get('w1').log.length, logLen, 'and logs nothing');
  assert.equal(get('w2').status, 'queued');
});

test('a run with nothing to do says so, tells nobody, and is on its schedule; off means off', async (t) => {
  const { request, sweep, heard } = setup(t);
  request('w1', { status: 'queued', updatedAt: ago(1) });
  assert.equal(await sweep.run(), 'nothing to do');
  assert.equal(sweep.state().lastRunAt, new Date(NOW).toISOString());
  assert.deepEqual([sweep.state().enabled, sweep.state().everyHours], [true, 4]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(heard().length, 0);
  const off = setup(t, { cleanup: { enabled: false, everyHours: 6 } });
  assert.match(await off.sweep.run(), /off/);
  assert.deepEqual([off.sweep.state().enabled, off.sweep.state().everyHours], [false, 6]);
});

test('gh down: the pull-request rule waits, the rest of the cleanup still runs', async (t) => {
  const { request, sweep, world, get } = setup(t);
  request('w1', { status: 'new', updatedAt: ago(30) });
  world.prs = undefined;
  assert.deepEqual(await sweep.checkPrs(), []);
  await sweep.run();
  assert.equal(get('w1').status, 'stalled');
});

test('w363: a full pass that starts while a PR pass runs waits for it, then asks, resumes and stalls every category, and logs each', async (t) => {
  const { request, worker, world, sweep, get } = setup(t);
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.map(String).join(' ')));
  // FINISHED, in the words Ben's workers used (old requests, no Request: lines, no PRs).
  const done = (id: string, report: string) => {
    request(id, { createdAt: ago(130), updatedAt: ago(30), sessionIds: [`s-${id}`] });
    worker(`s-${id}`, { lastActivityAt: ago(30), lastResult: report });
  };
  done('w92', "TL;DR: It's fully merged to develop, so I'm idle.");
  done('w157', 'TL;DR:** Deploy is fixed and merged into develop as 1e0ba7209.');
  done('w122', 'Nothing is open or pending.');
  done('w89', 'My task is finished.');
  // Not finished: waiting on CI.
  done('w95', 'Waiting on CI; I will merge when it is green.');
  // CUT OFF by a usage limit: the turn ended idle with Claude's limit line as its result.
  request('w17', { createdAt: ago(130), updatedAt: ago(30), sessionIds: ['s-w17'] });
  worker('s-w17', { lastActivityAt: ago(30), lastResult: "You've hit your session limit · resets 7pm" });
  // IDLE for days with no worker; and a SUPERSEDED old release.
  request('w10', { createdAt: ago(130), updatedAt: ago(100) });
  request('w83', { title: 'Release 0.50.0.60', brief: '/ff-agents:ci-release', status: 'active', createdAt: ago(130), updatedAt: ago(120) });
  request('w300', { title: 'Release 0.50.0.72', brief: '/ff-agents:ci-release', status: 'done', createdAt: ago(20), updatedAt: ago(10) });
  // A RUNNING worker is never touched, whatever its report says.
  request('w200', { createdAt: ago(130), updatedAt: ago(100), sessionIds: ['s-w200'] });
  worker('s-w200', { status: 'running', lastActivityAt: ago(100), lastResult: 'Done.' });

  // The PR pass holds the sweep busy (gh slow) when the full pass is due.
  let release!: () => void;
  const slow = new Promise<PrRecord[]>((r) => (release = () => r([])));
  world.prs = slow as unknown as PrRecord[];
  const prPass = sweep.checkPrs();
  await new Promise((r) => setTimeout(r, 20));
  const full = sweep.run();
  await new Promise((r) => setTimeout(r, 50));
  release();
  world.prs = [];
  await prPass;
  const summary = await full;
  assert.notEqual(summary, 'a cleanup is already running', 'it waited instead of skipping');
  assert.ok(sweep.state().lastRunAt, 'and recorded the run');

  // w1870: a report that reads as finished is asked for its DONE, not closed.
  assert.deepEqual(['w92', 'w157', 'w122', 'w89'].map((id) => get(id).status), ['active', 'active', 'active', 'active']);
  assert.match(get('w92').log.at(-1) ?? '', /asked worker s-w92 whether it is done, instead of closing it/);
  assert.notEqual(get('w95').status, 'done', 'waiting on CI is not finished');
  assert.deepEqual(world.resumed.map((r) => r.id).sort(), ['s-w122', 's-w157', 's-w17', 's-w89', 's-w92'], 'the limit-cut worker is resumed once (its limit has reset), the finished ones asked');
  assert.deepEqual([get('w10').status, get('w10').stalled?.kind], ['stalled', 'idle']);
  assert.deepEqual([get('w83').status, get('w83').stalled?.kind, get('w83').stalled?.by], ['stalled', 'superseded', 'w300']);
  assert.equal(get('w200').status, 'active', 'a running worker is never touched');
  for (const re of [/^ledger cleanup: asked w92 \(ben\): /, /^ledger cleanup: resumed w17 \(ben\): /, /^ledger cleanup: stalled w10 \(ben\): /, /^ledger cleanup: stalled w83 \(ben\): probably superseded by w300/, /^ledger cleanup: full pass: resumed 1, asked 4 whether done, stalled/]) {
    assert.ok(lines.some((l) => re.test(l)), `${re}\n${lines.join('\n')}`);
  }
});

test('w363: a usage limit not yet reset stalls the request with the reason; a worker that is idle for another reason is not cut off', async (t) => {
  const { request, worker, world, sweep, get } = setup(t);
  world.prs = [];
  world.clear = false;
  request('w34', { createdAt: ago(130), updatedAt: ago(30), sessionIds: ['s-w34'] });
  worker('s-w34', { lastActivityAt: ago(30), lastResult: "You've hit your weekly limit · resets Oct 6" });
  request('w35', { createdAt: ago(130), updatedAt: ago(2), sessionIds: ['s-w35'] });
  worker('s-w35', { lastActivityAt: ago(2), lastResult: 'I looked at the limit code: the weekly limit resets on Monday.' });
  await sweep.run();
  assert.deepEqual([get('w34').status, get('w34').stalled?.kind], ['stalled', 'cut-off']);
  assert.match(get('w34').stalled!.reason, /weekly limit.*the limit has not reset yet/);
  assert.equal(world.resumed.length, 0);
  assert.equal(get('w35').status, 'active', 'a report that mentions a limit is not a cut-off');
});

test('w370: auto-closed on a loose link, reopened by hand, closed by hand: the re-check leaves it closed', async (t) => {
  const { request, pr, world, sweep, get, o } = setup(t);
  // The ledger's clock is the sweep's here: w50, closed at ago(4), must not age with the wall clock (this began failing at
  // 2026-10-10T08:00Z, 7 days after NOW, when updateProblem refused to reopen a request "closed more than 7 days ago").
  (o as unknown as { now: () => Date }).now = () => new Date(NOW);
  const closedBy = { at: ago(4), how: 'prs' as const, pr: 1002, sha: 'a'.repeat(40), text: 'merged as #1002 (a684e5257e6b) on 2026-10-04' };
  request('w50', {
    requestedBy: LOTH, requesters: [LOTH], createdAt: ago(120), updatedAt: ago(4), status: 'done',
    autoClosed: closedBy, outcome: 'closed automatically: merged as #1002 (a684e5257e6b) on 2026-10-04',
    prs: [{ repo: REPO, number: 884, state: 'merged' }, { repo: REPO, number: 1002, state: 'merged' }],
    log: ['01:41 linked PR #884 (merged), PR #1002 (open)', '02:29 closed automatically by the ledger cleanup: merged as #1002 (a684e5257e6b) on 2026-10-04'],
  });
  world.prs = [pr(1002, { head: 'ffbox-f/altd-desync', createdAt: ago(6), mergedAt: ago(5) }), pr(884, { createdAt: ago(130), mergedAt: ago(125) })];
  const loth = o.personalFor(LOTH);
  loth.lastFrom = 'human';
  o.update(loth, { id: 'w50', reopen: true, note: 'Reopened: it was wrongly auto-closed as "merged as #1002".' });
  o.update(loth, { id: 'w50', close: 'done', note: "Closed at lothsahn's request (likely covered by w257/#961 and w287)." });
  const w = get('w50');
  assert.deepEqual([w.status, w.autoClosed, w.prs], ['done', undefined, []], 'a hand close clears the mark and the loose links');
  await sweep.checkPrs();
  assert.equal(get('w50').status, 'done', 'a person’s close is final');
  assert.equal(get('w50').outcome, "Closed at lothsahn's request (likely covered by w257/#961 and w287).");
  assert.doesNotMatch(get('w50').log.join('\n'), /reopened by the ledger cleanup/);
});

test('w370: a stale auto-close mark under a later hand close (from before the fix) is dropped, never acted on; the dispatcher’s close counts too', async (t) => {
  const { request, pr, world, sweep, get } = setup(t);
  const closedBy = (n: number) => ({ at: ago(4), how: 'prs' as const, pr: n, sha: 'a'.repeat(40), text: `merged as #${n} (aaaaaaaaaaaa) on 2026-10-04` });
  // w50 as it was at 06:33: reopened by hand on the old code (the mark stayed), then closed by hand.
  request('w50', {
    requestedBy: LOTH, requesters: [LOTH], createdAt: ago(120), updatedAt: ago(1), status: 'done', autoClosed: closedBy(1002),
    outcome: "Closed at lothsahn's request.", prs: [{ repo: REPO, number: 1002, state: 'merged' }],
    log: ['02:29 closed automatically by the ledger cleanup: merged as #1002 (a684e5257e6b) on 2026-10-04', '05:29 lothsahn: reopened; note: Reopened: wrongly auto-closed', "06:33 lothsahn: note: Closed at lothsahn's request.; closed as done"],
  });
  // w339 as it was at 02:26: auto-closed on #988, reopened by hand, then closed by the dispatcher on its own PR #1011.
  request('w339', {
    requestedBy: LOTH, requesters: [LOTH], createdAt: ago(10), updatedAt: ago(2), status: 'done', autoClosed: closedBy(988),
    outcome: 'Merged as PR #1011: the Express Logistics Bay text.', prs: [{ repo: REPO, number: 988, state: 'merged' }],
    log: ['01:54 closed automatically by the ledger cleanup: merged as #988 (3e375ee92d6e) on 2026-10-04', '01:54 lothsahn: reopened; note: Reopened', '02:26 dispatcher: done: Merged as PR #1011'],
  });
  // An ordinary automatic close on a loose link, nobody touched since: still checked and reopened.
  request('w8', { createdAt: ago(200), updatedAt: ago(4), status: 'done', autoClosed: closedBy(1013), outcome: 'closed automatically: merged as #1013', prs: [{ repo: REPO, number: 1013, state: 'merged' }], log: ['03:39 closed automatically by the ledger cleanup: merged as #1013 (7ee49a003bc9) on 2026-10-04'] });
  world.prs = [pr(1002, { createdAt: ago(6), mergedAt: ago(5) }), pr(988, { createdAt: ago(20), mergedAt: ago(15) }), pr(1013, { createdAt: ago(6), mergedAt: ago(5) })];
  await sweep.checkPrs();
  assert.deepEqual([get('w50').status, get('w50').autoClosed, get('w50').outcome], ['done', undefined, "Closed at lothsahn's request."]);
  assert.deepEqual([get('w339').status, get('w339').autoClosed, get('w339').outcome], ['done', undefined, 'Merged as PR #1011: the Express Logistics Bay text.']);
  assert.equal(get('w8').status, 'new', 'the cleanup’s own close is still checked');
  assert.equal(handledAfterAutoClose(['03:39 closed automatically by the ledger cleanup: merged as #1013', '05:30 reopened by the ledger cleanup: PR #1013 is not this request\'s']), false);
  assert.equal(handledAfterAutoClose(['02:29 closed automatically by the ledger cleanup: x', '05:29 ben: reopened']), true);
  assert.equal(handledAfterAutoClose(['02:29 closed automatically by the ledger cleanup: x', '05:31 worker ab12cd34: FIX-LANDED 1a2b3c4d']), true);
});

// ---------------------------------------------------------------- w419: DONE markers, the wrap-up and the follow-up

const told = (store: Store, o: Agents['orchestrators'], who: Requester, prefix: string) =>
  store.readTranscript(o.personalFor(who).info.id).filter((e) => e.kind === 'user' && e.text.startsWith(prefix));

test('w419: DONE: wNNN from its own worker closes the request with the report as the note; a mention in a sentence does not', async (t) => {
  const { request, worker, o, get, store } = setup(t);
  request('w1', { sessionIds: ['s1'], prs: [{ repo: REPO, number: 11, state: 'merged', at: ago(5), via: 'line' }] });
  request('w2', { sessionIds: ['s1'] });
  const s1 = worker('s1');
  o.workerTurnEnded(s1, 'Started on it. Reply DONE: w2 when you are sure, the brief says.');
  assert.equal(get('w2').status, 'active', 'DONE inside a sentence is not a marker');
  o.workerTurnEnded(s1, 'TL;DR: #11 merged and the check ran clean.\n\n**DONE: w1**\nLearned: nothing new');
  const w = get('w1');
  assert.equal(w.status, 'done');
  assert.equal(w.outcome, 'TL;DR: #11 merged and the check ran clean.');
  assert.match(w.log.at(-1)!, /closed as done: worker s1 said DONE: w1\. Its report: TL;DR: #11 merged/);
  await until('its person hears', () => told(store, o, BEN, '[ledger] w1').length === 1);
  assert.equal(get('w2').status, 'active', 'the other request of the same worker stays open');
});

test('w4968: one final message with "DONE: wA. <prose>" and "wB: still open: ..." closes wA and keeps wB open; two DONEs close both; DONE plus paused', async (t) => {
  const { request, worker, o, get } = setup(t);
  // cf9dfb2f's report at 06:33Z on 2026-11-21, as it ended (w4964 and w4963): the DONE line goes on in prose after a period,
  // with its Learned: in the same line. w4964 was never closed and sat Stalled until a sweep closed it by hand.
  request('w4964', { sessionIds: ['s1'], prs: [] });
  request('w4963', { sessionIds: ['s1'], prs: [] });
  const s1 = worker('s1');
  o.workerTurnEnded(
    s1,
    '**w4964 is done:** I merged ffu PR #924 (rows W1e to W1j) at 06:32Z, as merge commit ad75b93d.\n\n' +
      '**w4963 is still waiting:** CI run 44874955881 on ffu PR #923 was in progress at 14 min when I checked.\n\n' +
      'Nothing of mine is running and nothing is needed from you.\n\n' +
      'DONE: w4964. ffu PR #924 merged as ad75b93d, docs only, with no CI because ffu\'s CI skips docs-only pull requests. Ships in: nothing players run (FFU docs). pre-1.0: no. Learned: nothing new; the skip is already written down beside the code in ffu `.github/workflows/ci.yml:17-20`.\n' +
      'w4963: still open: blocked on CI on Final-Factory/ffu#923',
  );
  assert.equal(get('w4964').status, 'done', 'the DONE line closes its own request');
  assert.match(get('w4964').log.join('\n'), /closed as done: worker s1 said DONE: w4964/);
  assert.notEqual(get('w4963').status, 'done', 'the still-open line keeps the other request open');
  // Two DONEs in one message close both.
  request('w10', { sessionIds: ['s2'], prs: [] });
  request('w11', { sessionIds: ['s2'], prs: [] });
  request('w12', { sessionIds: ['s2'], prs: [] });
  const s2 = worker('s2');
  o.workerTurnEnded(s2, 'Both merged.\n\nDONE: w10. The first one.\nDONE: w11 (the second)\nw12: paused: waiting for w10\nLearned: nothing new');
  assert.deepEqual([get('w10').status, get('w11').status], ['done', 'done']);
  assert.notEqual(get('w12').status, 'done', 'a paused line keeps its request open');
});

test('w419: a DONE is refused back to the worker while a PR is open, a step after the merge is not covered, or it is not its worker; a hand close stays', async (t) => {
  const { request, worker, o, get } = setup(t);
  request('w1', { sessionIds: ['s1'], prs: [{ repo: REPO, number: 11, state: 'merged', at: ago(5), via: 'line' }, { repo: REPO, number: 12, state: 'open', via: 'line' }] });
  request('w2', { sessionIds: ['s1'], brief: 'Fix it, then run the paired determinism audit after the merge.', prs: [{ repo: REPO, number: 13, state: 'merged', at: ago(5), via: 'line' }] });
  request('w3', { sessionIds: ['s9'] });
  request('w4', { sessionIds: ['s1'], status: 'cancelled' });
  const s1 = worker('s1');
  o.workerTurnEnded(s1, 'Merged.\nDONE: w1\nDONE: w2\nDONE: w3\nDONE: w4\nLearned: nothing new');
  assert.equal(get('w1').status, 'active');
  assert.match(get('w1').log.join('\n'), /said DONE, refused: PR #12 is still open: merge or close it first/);
  assert.equal(get('w2').status, 'active');
  assert.match(get('w2').log.join('\n'), /refused: its brief asks for a step after the merge .*say in the report what it showed/);
  assert.equal(get('w3').status, 'active', 'not its worker');
  assert.equal(get('w4').status, 'cancelled', 'a request closed by hand stays closed (w370)');
  // The report covers the step: now it closes.
  o.workerTurnEnded(s1, 'The paired audit after the merge passed: no divergence on 544 heartbeats.\nDONE: w2\nLearned: nothing new');
  assert.equal(get('w2').status, 'done');
});

test('w741: a DONE carries a Learned: line; without one it is refused and the worker told; a reopened request needs the check, not "nothing new"', async (t) => {
  const { request, worker, o, get } = setup(t);
  request('w1', { sessionIds: ['s1'], prs: [{ repo: REPO, number: 11, state: 'merged', at: ago(5), via: 'line' }] });
  request('w2', { sessionIds: ['s1'], reopenedAt: ago(30), prs: [{ repo: REPO, number: 14, state: 'merged', at: ago(5), via: 'line' }] });
  const s1 = worker('s1');
  o.workerTurnEnded(s1, 'Merged.\nDONE: w1');
  assert.equal(get('w1').status, 'active');
  assert.match(get('w1').log.join('\n'), /said DONE, refused: say what it taught you: add a line `Learned: <the file or PR where you wrote it down>`, `Learned: problem: <what got in the way, where>` or `Learned: nothing new`/);
  o.workerTurnEnded(s1, 'Merged.\nDONE: w1\n**Learned:** nothing new');
  assert.equal(get('w1').status, 'done', 'markdown around the line is fine');
  // w704: closed on unit tests, reopened by its person: the DONE names the check that would have caught it.
  o.workerTurnEnded(s1, 'Live SP and MP runs fill both holds.\nDONE: w2\nLearned: nothing new');
  assert.equal(get('w2').status, 'active');
  assert.match(get('w2').log.join('\n'), /refused: a person reopened it: the `Learned:` line names the check that would have caught the miss/);
  o.workerTurnEnded(s1, 'Live SP and MP runs fill both holds.\nDONE: w2\nLearned: evidence-gate checklists/done.md item 2, the brief\'s Done item by item (final-factory-agents #19)');
  assert.equal(get('w2').status, 'done');
});

test('w419: sent to another request, a worker is asked first to wrap up the one it was on; its answer goes to that request’s log', async (t) => {
  const { request, worker, o, get } = setup(t);
  request('w1', { sessionIds: ['s1'], links: { s1: { at: ago(30), how: 'sent' } } });
  request('w2', { status: 'new', createdAt: ago(1) });
  const s1 = worker('s1');
  assert.equal(o.wrapUpBefore('s1', 'w1'), '', 'the request it is on: no wrap-up');
  const pre = o.wrapUpBefore('s1', 'w2');
  assert.match(pre, /^\[wrap-up\] Before the new work below: you were on w1 "Fix w1"\. .*`DONE: <id>`.*`<id>: still open: <what>` if you go on with it as well.*`<id>: paused: <why>` if you set it aside until w2 is done\. Then carry on with the new work/);
  assert.match(get('w1').log.at(-1)!, /worker s1 was sent w2: asked to wrap w1 up first/);
  o.linkWorker('w2', s1, 'sent to worker s1');
  o.workerTurnEnded(s1, 'Started w2: reading the save.\n\nw1: still open: the 2-peer check after the merge.');
  assert.equal(get('w1').status, 'active');
  assert.match(get('w1').log.at(-1)!, /wrap-up from worker s1: w1: still open: the 2-peer check after the merge\./);
  assert.equal(get('w1').outcome, 'w1: still open: the 2-peer check after the merge.');
  assert.equal(get('w2').outcome, 'Started w2: reading the save.');
  // A DONE in the wrap-up closes it like any DONE.
  request('w3', { status: 'new', createdAt: ago(0.5) });
  o.wrapUpBefore('s1', 'w3');
  o.linkWorker('w3', s1, 'sent to worker s1');
  o.workerTurnEnded(s1, 'On w3 now.\nDONE: w2\nLearned: nothing new');
  assert.equal(get('w2').status, 'done');
});

test('w915: a request a busy worker holds is never stalled or asked about, even sent on to a later request; one it let go of still is', async (t) => {
  const { request, worker, world, sweep, get } = setup(t);
  // w909 on 2026-10-10: its worker was sent w911 and went on with w909's PR; the page said "Stalled, moved on to w911".
  request('w1', { sessionIds: ['s1'], updatedAt: ago(40), createdAt: ago(80), links: { s1: { at: ago(80), how: 'sent' } }, prs: [{ repo: REPO, number: 21, state: 'merged', at: ago(8), via: 'line' }], brief: 'Fix it, then run the paired audit after the merge.' });
  request('w2', { sessionIds: ['s1'], updatedAt: ago(1), createdAt: ago(2), links: { s1: { at: ago(2), how: 'sent' } } });
  worker('s1', { status: 'running', lastActivityAt: ago(0.1) });
  request('w3', { sessionIds: ['s3'], updatedAt: ago(40), createdAt: ago(80), links: { s3: { at: ago(80), how: 'sent' } }, setAside: { s3: { at: ago(3), kind: 'paused', for: 'w4' } } });
  request('w4', { sessionIds: ['s3'], updatedAt: ago(1), createdAt: ago(3), links: { s3: { at: ago(4), how: 'sent' } } });
  worker('s3', { status: 'running', lastActivityAt: ago(0.1) });
  request('w5', { sessionIds: ['s5'], updatedAt: ago(40), createdAt: ago(80), links: { s5: { at: ago(80), how: 'sent' } } });
  request('w6', { sessionIds: ['s5'], updatedAt: ago(1), createdAt: ago(2), links: { s5: { at: ago(2), how: 'sent' } } });
  worker('s5', { status: 'stopped', lastActivityAt: ago(40) });
  await sweep.run();
  assert.equal(get('w1').status, 'active', 'held by a busy worker: not stalled');
  assert.equal(get('w1').followUp, undefined, 'and not asked "Is it done?"');
  assert.equal(get('w3').status, 'active', 'paused by a busy worker: not stalled');
  assert.equal(get('w5').status, 'stalled', 'its worker stopped: nothing works on it');
  assert.deepEqual(world.resumed, []);
});

test('w915: the wrap-up asks about everything the worker holds; paused sets it aside for the new request, silence lets it go, still open keeps it', async (t) => {
  const { request, worker, o, get, store } = setup(t);
  request('w1', { sessionIds: ['s1'], links: { s1: { at: ago(30), how: 'sent' } } });
  request('w2', { sessionIds: ['s1'], links: { s1: { at: ago(20), how: 'sent' } } });
  request('w3', { sessionIds: ['s1'], links: { s1: { at: ago(10), how: 'sent' } } });
  request('w4', { status: 'new', createdAt: ago(1) });
  const s1 = worker('s1', { status: 'running' });
  const pre = o.wrapUpBefore('s1', 'w4');
  assert.match(pre, /you were on w1 "Fix w1", w2 "Fix w2", w3 "Fix w3"\./, 'also the older ones it held on to, not only the request its turn was on');
  assert.match(pre, /`w1: paused: <why>` if you set it aside until w4 is done|`<id>: paused: <why>` if you set it aside until w4 is done/);
  o.linkWorker('w4', s1, 'sent to worker s1');
  o.workerTurnEnded(s1, 'On w4 now.\n\nw1: paused: the runner group needs an admin; back on it after w4\nw3: still open: the 2-peer check');
  assert.equal(get('w1').setAside?.s1?.kind, 'paused');
  assert.equal(get('w1').setAside?.s1?.for, 'w4');
  assert.equal(get('w2').setAside?.s1?.kind, 'released', 'asked, it said nothing about w2');
  assert.match(get('w2').log.at(-1)!, /did not say how w2 stands in its wrap-up; no longer counted as working on it/);
  assert.equal(get('w3').setAside, undefined, 'still open: it goes on with it');
  const live = workLiveAll([get('w1'), get('w2'), get('w3'), get('w4')], { session: (id) => store.sessions.get(id), now: NOW });
  assert.deepEqual([...live].map(([id, l]) => `${id}:${l.state}`), ['w1:paused', 'w2:stalled', 'w3:working', 'w4:working']);
  assert.equal(live.get('w1')?.why, 'worker s1 on w4 first');
  // A paused line outside a wrap-up counts too, for the request the turn is on; "still open" takes it up again.
  o.workerTurnEnded(s1, 'w3: paused: waiting on the audit slot');
  assert.equal(get('w3').setAside?.s1?.for, 'w4');
  o.workerTurnEnded(s1, 'w3: still open: the audit slot came');
  assert.equal(get('w3').setAside, undefined);
});

test('w419: merged and open for a step after the merge, quiet 6 hours: its worker is asked once a day, also while busy on another request; gone, it stalls', async (t) => {
  const { request, worker, pr, world, sweep, get, store } = setup(t);
  const brief = 'Fix it, then run the paired audit after the merge.';
  request('w1', { brief, sessionIds: ['s1'] });
  worker('s1', { lastActivityAt: ago(10) });
  // w2's worker moved on to w5 (newer) and is running there: the PR pass skips w2, so its PR is linked as an earlier pass left it.
  // It let w2 go in the wrap-up (said nothing about it); w6 it still holds (w915), so the cleanup leaves w6 alone.
  request('w2', { brief, sessionIds: ['s2'], createdAt: ago(72), setAside: { s2: { at: ago(4), kind: 'released' } }, prs: [{ repo: REPO, number: 22, state: 'merged', at: ago(8), via: 'line' }], log: ['04:00 PR #22 merged; still open: its brief asks for a step after the merge (a check, an audit, a verification)'] });
  request('w6', { brief, sessionIds: ['s2'], createdAt: ago(80), prs: [{ repo: REPO, number: 26, state: 'merged', at: ago(8), via: 'line' }], log: ['04:00 PR #26 merged; still open: its brief asks for a step after the merge (a check, an audit, a verification)'] });
  request('w5', { sessionIds: ['s2'], createdAt: ago(3) });
  worker('s2', { status: 'running', lastActivityAt: ago(0.1) });
  request('w3', { brief, sessionIds: ['gone'] });
  request('w4', { brief, sessionIds: ['s4'] });
  worker('s4', { lastActivityAt: ago(2) });
  world.prs = [pr(21, { body: 'Request: w1', mergedAt: ago(8) }), pr(23, { body: 'Request: w3', mergedAt: ago(8) }), pr(24, { body: 'Request: w4', mergedAt: ago(8) })];
  const summary = await sweep.run();
  assert.match(summary, /asked 2 whether done/);
  assert.deepEqual(world.resumed.map((r) => r.id).sort(), ['s1', 's2']);
  const ask = world.resumed.find((r) => r.id === 's1')!.text;
  assert.match(ask, /^\[ledger cleanup\] Is w1 "Fix w1" done\? PR #21 merged \(2026-10-03 04:00 UTC\) and it stayed open: its brief asks for a step after the merge.*a line `DONE: w1`/);
  assert.equal(get('w1').followUp?.sessionId, 's1');
  assert.match(get('w1').log.join('\n'), /ledger cleanup asked worker s1 whether it is done \(no word for 8 h since PR #21 merged/);
  assert.equal(get('w3').status, 'stalled');
  assert.match(get('w3').stalled!.reason, /^follow-up unconfirmed: its brief asks for a step after the merge .*no worker is left to ask/);
  assert.equal(get('w4').followUp, undefined, 'word 2 hours ago: not asked yet');
  assert.equal(get('w5').followUp, undefined);
  assert.equal(get('w6').followUp, undefined, 'its worker s2 is mid-turn and still holds it: not asked, not stalled');
  // Once a day: the next pass asks nobody again.
  await sweep.run();
  assert.equal(world.resumed.length, 2);
  assert.ok(store);
});

// ---------------------------------------------------------------- w434: a request with several workers

test('w11194: a worker whose part is done is sent no notice of it: the turn that started took its DONE, and so its temp folder stayed (w2041: 8 identical notices to f09cb847)', async (t) => {
  const { request, worker, o, get, sessions } = setup(t);
  const sent: { id: string; text: string }[] = [];
  (sessions as unknown as { send: (id: string, text: string) => void }).send = (id, text) => void sent.push({ id, text });
  request('w1976', { sessionIds: ['f09cb847', '92fef195'] });
  const host = worker('f09cb847');
  worker('92fef195', { status: 'running' });
  const done = 'My host leg of w1976 is finished.\nDONE: w1976\nLearned: nothing new';
  o.workerTurnEnded(host, done);
  const told = () => sent.filter((m) => m.id === 'f09cb847' && m.text.startsWith('[ledger]'));
  assert.equal(told().length, 0);
  assert.deepEqual(host.saidDone?.on, ['w1976']);
  for (let i = 0; i < 7; i++) o.workerTurnEnded(host, `Nothing has changed.\n${done}`);
  assert.equal(told().length, 0);
  assert.equal(get('w1976').log.filter((l) => /said DONE for its part/.test(l)).length, 1);
  assert.match(get('w1976').done!['f09cb847'].text ?? '', /Nothing has changed/);
  // What it waits on changes (a third worker joins).
  request('w1976', { ...get('w1976'), sessionIds: ['f09cb847', '92fef195', 's3'] });
  worker('s3', { status: 'running' });
  o.workerTurnEnded(host, done);
  assert.equal(told().length, 0);
  // The last worker's DONE still closes it.
  o.workerTurnEnded(worker('92fef195'), 'Client leg done.\nDONE: w1976\nLearned: nothing new');
  o.workerTurnEnded(worker('s3'), 'Done.\nDONE: w1976\nLearned: nothing new');
  assert.equal(get('w1976').status, 'done');
});

test('w434: with two workers on a request, the first one\'s DONE records its part and keeps it open; the last one\'s closes it', async (t) => {
  const { request, worker, o, get, store } = setup(t);
  // w428 on 2026-10-05: worker 2092b20c's DONE after its hardware read closed the request while the placement work was unpushed.
  request('w1', { sessionIds: ['s1', 's2'], links: { s1: { at: ago(3), how: 'sent' }, s2: { at: ago(2), how: 'sent' } } });
  const s1 = worker('s1');
  worker('s2', { status: 'running' });
  o.workerTurnEnded(s1, 'BEAST hardware read: the CPU throttles at 95 °C.\nDONE: w1\nLearned: nothing new');
  assert.equal(get('w1').status, 'active', "one worker's DONE does not close it");
  assert.deepEqual(Object.keys(get('w1').done ?? {}), ['s1']);
  assert.match(get('w1').log.join('\n'), /worker s1 said DONE for its part; still on it: s2$/m);
  // The last worker's DONE closes it, on its report.
  o.workerTurnEnded(worker('s2'), 'Placement preference merged as #104.\nDONE: w1\nLearned: nothing new');
  assert.equal(get('w1').status, 'done');
  assert.equal(get('w1').outcome, 'Placement preference merged as #104.');
  assert.match(get('w1').log.join('\n'), /closed as done: worker s2 said DONE: w1 \(its workers s1, s2 each said DONE\)/);
  await until('its person hears', () => told(store, o, BEN, '[ledger] w1').length === 1);
});

test('w434: the last worker ending (or moving on) closes a request its other workers said DONE for; a missing step still holds it', async (t) => {
  const { request, worker, o, get } = setup(t);
  request('w1', { sessionIds: ['s1', 's2'] });
  const s1 = worker('s1');
  const s2 = worker('s2', { status: 'running' });
  o.workerTurnEnded(s1, 'My part is in.\nDONE: w1\nLearned: nothing new');
  assert.equal(get('w1').status, 'active');
  // s2 stops (the idle reaper, a stop by hand): nobody is left on it, so s1's DONE closes it.
  store(s2, 'stopped');
  o.workerEnded(s2);
  assert.equal(get('w1').status, 'done');
  assert.match(get('w1').log.at(-1)!, /closed as done: its last worker still on it, s2, ended, and worker s1 had said DONE/);
  // A worker sent newer work has moved on: it no longer holds the request open.
  request('w2', { sessionIds: ['s3', 's4'], links: { s3: { at: ago(5), how: 'sent' }, s4: { at: ago(5), how: 'sent' } } });
  request('w3', { sessionIds: ['s4'], links: { s4: { at: ago(1), how: 'sent' } } });
  worker('s4', { status: 'running' });
  o.workerTurnEnded(worker('s3'), 'Done here.\nDONE: w2\nLearned: nothing new');
  assert.equal(get('w2').status, 'done', 's4 moved on to w3');
  // A step after the merge the report does not cover keeps it open even when the last worker ends.
  request('w5', { sessionIds: ['s5', 's6'], brief: 'Fix it, then run the paired determinism audit after the merge.' });
  o.workerTurnEnded(worker('s5'), 'Fixed.\nDONE: w5\nLearned: nothing new');
  const s6 = worker('s6', { status: 'stopped' });
  o.workerEnded(s6);
  assert.equal(get('w5').status, 'active');
  assert.match(get('w5').log.at(-1)!, /worker s6 ended; its other workers said DONE, but it stays open: its brief asks for a step after the merge/);

  function store(s: SessionInfo, status: SessionInfo['status']) {
    worker(s.id, { ...s, status });
  }
});

test('w475: a request whose worker is Waiting (a check-in, a background task, a queued message) is not stalled or asked about', async (t) => {
  const { request, worker, sweep, get } = setup(t);
  request('w1', { sessionIds: ['s1'], updatedAt: ago(70) });
  worker('s1', { lastActivityAt: ago(60), wakeAt: new Date(NOW + 10 * 60_000).toISOString() });
  request('w2', { sessionIds: ['s2'], updatedAt: ago(70) });
  worker('s2', { lastActivityAt: ago(60), backgroundTasks: 1 });
  request('w3', { sessionIds: ['s3'], updatedAt: ago(70) });
  worker('s3', { lastActivityAt: ago(60) });
  await sweep.run();
  assert.equal(get('w1').status, 'active', 'its worker checks in later');
  assert.equal(get('w2').status, 'active', 'its worker has a background task open');
  assert.equal(get('w3').status, 'stalled', 'idle with nothing pending: stalled, as before');
});

// ---------------------------------------------------------------- w515: PR states read live, refused DONEs re-checked

test('w515: a DONE seconds after its PR merged closes the request: the open PR is read live before refusing', async (t) => {
  const { request, worker, pr, world, sweep, o, get } = setup(t);
  // w484 on 2026-10-06: PR #1092 merged at 01:55:49, the DONE came at 01:56:24, the ledger still held it open.
  request('w1', { sessionIds: ['s1'], prs: [{ repo: REPO, number: 1092, state: 'open', via: 'line' }] });
  const s1 = worker('s1');
  o.prsLive = (id) => sweep.refreshLive(id);
  world.view = (n) => (n === 1092 ? pr(1092, { body: 'Request: w1', mergedAt: ago(0.01) }) : undefined);
  o.workerTurnEnded(s1, 'TL;DR: merged as #1092; the 2-peer check passed before the merge.\nDONE: w1\nLearned: nothing new');
  await until('it closes', () => get('w1').status === 'done');
  const w = get('w1');
  assert.deepEqual(w.prs?.map((p) => [p.number, p.state]), [[1092, 'merged']]);
  assert.match(w.log.join('\n'), /pull request states updated \(read live from GitHub\): PR #1092 merged/);
  assert.match(w.log.join('\n'), /closed as done: worker s1 said DONE: w1 \(its PR states read live from GitHub\)/);
  assert.doesNotMatch(w.log.join('\n'), /refused/);
  assert.deepEqual(world.viewed, [1092]);
});

test('w515: when gh cannot read the PR, the refusal says it could not verify it, not that it is still open', async (t) => {
  const { request, worker, sweep, o, get } = setup(t);
  request('w1', { sessionIds: ['s1'], prs: [{ repo: REPO, number: 11, state: 'open', via: 'line' }] });
  const s1 = worker('s1');
  o.prsLive = (id) => sweep.refreshLive(id);
  o.workerTurnEnded(s1, 'Merged.\nDONE: w1\nLearned: nothing new');
  await until('it is refused', () => get('w1').log.some((l) => /refused/.test(l)));
  assert.equal(get('w1').status, 'active');
  assert.match(get('w1').log.join('\n'), /said DONE, refused: couldn't verify PR #11 on GitHub just now \(the ledger last read it as open\)/);
  assert.doesNotMatch(get('w1').log.join('\n'), /still open/);
  // A live read that throws is the same: unverified.
  request('w2', { sessionIds: ['s1'], prs: [{ repo: REPO, number: 12, state: 'open', via: 'line' }] });
  o.prsLive = async () => {
    throw new Error('gh: HTTP 502');
  };
  o.workerTurnEnded(s1, 'Merged.\nDONE: w2\nLearned: nothing new');
  await until('it is refused', () => get('w2').log.some((l) => /refused/.test(l)));
  assert.match(get('w2').log.join('\n'), /couldn't verify PR #12/);
});

test('w515: a PR closed without merging and its merged replacement: the DONE closes the request (#1081 then #1087)', async (t) => {
  const { request, worker, pr, world, sweep, o, get } = setup(t);
  // w443: #1081 was closed and superseded by #1087, which merged; the ledger held both as open.
  request('w1', { sessionIds: ['s1'], prs: [{ repo: REPO, number: 1081, state: 'open', via: 'line' }, { repo: REPO, number: 1087, state: 'open', via: 'line' }] });
  const s1 = worker('s1');
  o.prsLive = (id) => sweep.refreshLive(id);
  world.view = (n) => (n === 1081 ? pr(1081, { state: 'closed', mergedAt: undefined, closedAt: ago(2) }) : n === 1087 ? pr(1087, { mergedAt: ago(0.01) }) : undefined);
  o.workerTurnEnded(s1, 'The fix merged as #1087 (#1081 was closed, superseded by it).\nDONE: w1\nLearned: nothing new');
  await until('it closes', () => get('w1').status === 'done');
  assert.deepEqual(get('w1').prs?.map((p) => [p.number, p.state]), [[1081, 'closed'], [1087, 'merged']]);
  // The same in the 5-minute pass: the list has both, the request is closed as merged, the closed one is not a blocker.
  request('w2', { sessionIds: ['s2'], prs: [{ repo: REPO, number: 2081, state: 'open', via: 'line' }, { repo: REPO, number: 2087, state: 'open', via: 'line' }] });
  worker('s2', { lastResult: 'The fix is up as #2087.\nDONE: w2' });
  world.prs = [pr(2081, { body: 'Request: w2', state: 'closed', mergedAt: undefined, closedAt: ago(3) }), pr(2087, { body: 'Request: w2', mergedAt: ago(1) })];
  assert.deepEqual(await sweep.checkPrs(), ['w2']);
  assert.equal(get('w2').autoClosed?.pr, 2087);
});

test('w515: a DONE refused on a stale open PR closes on the next pass once the PR shows merged; a busy or closed request gets fresh states too', async (t) => {
  const { request, worker, pr, world, sweep, o, get } = setup(t);
  // No live read (as before w515): refused on the cached state.
  request('w1', { sessionIds: ['s1'], brief: 'Done when: a 2-peer check passes; the PR is merged once it is green and verified.', prs: [{ repo: REPO, number: 1089, state: 'open', via: 'line' }] });
  const s1 = worker('s1');
  o.workerTurnEnded(s1, 'TL;DR: merged as #1089. Checked in a built player at 1080p, 1440p and Steam Deck, and the 2-peer check passed.\nDONE: w1\nLearned: nothing new');
  assert.match(get('w1').log.join('\n'), /refused: PR #1089 is still open/);
  // Its worker answers the refusal with another DONE, whose own text names no check (w454's second report).
  o.workerTurnEnded(s1, 'PR #1089 was merged at 01:32 UTC; gh pr view reports state MERGED.\nDONE: w1\nLearned: nothing new');
  assert.match(get('w1').done!.s1.text!, /2-peer check passed[^]*gh pr view reports/, 'both DONE reports are kept for the re-check');
  // A busy request (its worker is on it) and a closed one.
  request('w2', { sessionIds: ['s2'], prs: [{ repo: REPO, number: 22, state: 'open', via: 'line' }] });
  worker('s2', { status: 'running' });
  request('w3', { status: 'done', sessionIds: [], prs: [{ repo: REPO, number: 33, state: 'open', via: 'line' }] });
  world.prs = [pr(1089, { body: 'Request: w1', mergedAt: ago(0.1) }), pr(22, { body: 'Request: w2', mergedAt: ago(0.1) }), pr(33, { body: 'Request: w3', mergedAt: ago(5) })];
  await sweep.checkPrs();
  const w1 = get('w1');
  assert.equal(w1.status, 'done');
  assert.match(w1.log.join('\n'), /closed as done: worker s1 said DONE at \d\d:\d\d UTC and was refused then; PR #1089 merged since/);
  assert.equal(get('w2').status, 'active', 'its worker is running: states only, never closed');
  assert.deepEqual(get('w2').prs?.map((p) => p.state), ['merged']);
  assert.equal(get('w3').status, 'done');
  assert.deepEqual(get('w3').prs?.map((p) => p.state), ['merged'], 'a closed request no longer lists a merged PR as open (w443)');
});

test('w515: a refused DONE whose report does not cover a step after the merge stays refused; a report saying a PR merged reads it live', async (t) => {
  const { request, worker, pr, world, sweep, o, get } = setup(t);
  request('w1', { sessionIds: ['s1'], brief: 'Fix it, then run the paired determinism audit after the merge.', prs: [{ repo: REPO, number: 11, state: 'open', via: 'line' }] });
  const s1 = worker('s1');
  o.workerTurnEnded(s1, 'It is in.\nDONE: w1\nLearned: nothing new');
  world.prs = [pr(11, { body: 'Request: w1', mergedAt: ago(0.1) })];
  await sweep.checkPrs();
  assert.equal(get('w1').status, 'active');
  assert.match(get('w1').log.join('\n'), /PR #11 merged; still open: its brief asks for a step after the merge/);
  // A report that says #21 merged reads it live at once.
  request('w2', { sessionIds: ['s2'], prs: [{ repo: REPO, number: 21, state: 'open', via: 'line' }] });
  const s2 = worker('s2');
  o.prsLive = (id) => sweep.refreshLive(id);
  world.view = (n) => (n === 21 ? pr(21, { mergedAt: ago(0.01) }) : undefined);
  o.workerTurnEnded(s2, 'PR #21 is merged into develop; waiting on the nightly before I call it done.');
  await until('its state is read', () => get('w2').prs?.[0].state === 'merged');
  assert.equal(get('w2').status, 'active', 'no DONE: the PR pass decides, not the report');
});

test('w515: the one-time repair reads every PR the ledger holds as open, once, and logs what stays open and why', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  // Older than the list reaches: only a read by number finds them.
  request('w1', { status: 'done', prs: [{ repo: REPO, number: 1087, state: 'open', via: 'line' }] });
  request('w2', { sessionIds: ['s2'], prs: [{ repo: REPO, number: 1085, state: 'open', via: 'line', partOf: true }] });
  worker('s2');
  world.prs = [];
  world.view = (n) => (n === 1087 || n === 1085 ? pr(n, { body: n === 1085 ? 'Part of: w2' : 'Request: w1', mergedAt: ago(10) }) : undefined);
  const logs: string[] = [];
  const log = t.mock.method(console, 'log', (...a: unknown[]) => void logs.push(a.join(' ')));
  await sweep.checkPrs();
  log.mock.restore();
  assert.deepEqual(world.viewed.sort(), [1085, 1087]);
  assert.deepEqual(get('w1').prs?.map((p) => p.state), ['merged']);
  assert.equal(get('w2').status, 'active');
  assert.ok(logs.some((l) => /PR repair: w2 stays open: PR #1085 is one step of it/.test(l)), logs.join('\n'));
  // Once: a later pass reads no closed request's PR by number again.
  world.viewed = [];
  request('w3', { status: 'done', prs: [{ repo: REPO, number: 9, state: 'open', via: 'line' }] });
  await sweep.checkPrs();
  assert.deepEqual(world.viewed, []);
});

test('w643: a Blocked request whose blocker is open and progressing is never stalled, however quiet, nor asked "Is it done?"; a merged PR with nothing left still closes it', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  request('w633', { updatedAt: ago(1), sessionIds: ['s633'] });
  worker('s633', { status: 'running', lastActivityAt: ago(0.1) });
  // w634 waits on w633 for days with nothing touching it; w641 waits on the next portal deploy.
  request('w634', { status: 'blocked', updatedAt: ago(100), blocked: { kind: 'request', ref: 'w633', what: "w633's timing table", at: ago(100), by: 'dispatcher' } });
  request('w641', { status: 'blocked', updatedAt: ago(100), blocked: { kind: 'deploy', what: 'the next portal deploy', at: ago(100), by: 'dispatcher', sha: 'aaa1111' } });
  // A blocked request with a merged PR and a step after the merge: no "Is it done?" while it is blocked.
  request('w642', { status: 'blocked', brief: 'Fix it, then run the paired audit after the merge.', sessionIds: ['s642'], blocked: { kind: 'time', until: new Date(NOW + 3_600_000).toISOString(), what: 'after the nightly run', at: ago(20), by: 'dispatcher' } });
  worker('s642', { lastActivityAt: ago(10) });
  // A blocked request whose PR merged with nothing left closes as done, like any other.
  request('w650', { status: 'blocked', sessionIds: ['s650'], blocked: { kind: 'machine', ref: 'm5', what: 'the M5 asleep', at: ago(5), by: 'dispatcher' } });
  worker('s650', { lastActivityAt: ago(4), lastResult: 'PR #65 merged and verified.\nDONE: w650' });
  world.prs = [pr(64, { body: 'Request: w642', mergedAt: ago(8) }), pr(65, { body: 'Request: w650', mergedAt: ago(3) })];
  await sweep.run();
  assert.equal(get('w634').status, 'blocked', 'its blocker w633 is being worked');
  assert.equal(get('w641').status, 'blocked');
  assert.equal(get('w642').status, 'blocked');
  assert.equal(get('w642').followUp, undefined, 'not asked "Is it done?" while blocked');
  assert.deepEqual(world.resumed.map((r) => r.id), []);
  assert.equal(get('w650').status, 'done', get('w650').log.join('\n'));
});

// ---------------------------------------------------------------- w2493: moved and re-blocked, still open

test('w2493: w2443 as it happened: merged and deployed, moved off its worker (w1600) and re-blocked on another request, stays open and is not resumed', async (t) => {
  const { request, worker, pr, world, sweep, get, o } = setup(t);
  const woke: string[] = [];
  (o as unknown as { d: { restoreWake: (id: string, note: string) => boolean } }).d.restoreWake = (id) => (woke.push(id), true);
  // 2026-10-28: #755 merged at 19:48, the portal ran it at 20:04, the worker waited for a throwaway target for the live check.
  request('w1', {
    sessionIds: ['s1'],
    brief: 'Pausing a machine stops its runs.\n\nDone-criteria:\n- A live check on one machine: pause it with work running.\n- PR merged on green CI and deployed.',
  });
  worker('s1', { lastActivityAt: ago(4), lastResult: 'w1: still open: waiting on the orchestrator to place a throwaway target on LothLaptop once w9 ends, for the live pause re-check' });
  world.prs = [pr(755, { repo: APP, body: 'Request: w1', sha: 'c'.repeat(40) })];
  world.portal = 'd0d0d0d';
  world.ancestors.add(`${'c'.repeat(40)}:d0d0d0d`);
  // 23:57: stop_agent move_to takes it off s1; 23:58: the dispatcher blocks it on w9 finishing.
  o.moveOff(get('w1'), 's1', 'moved: it moves to lothdesktop: beast is cleared for a build');
  o.ledgerEdit('w1', 'dispatcher: blocked on w9 finishing', (x) => {
    x.status = 'blocked';
    x.blocked = { kind: 'request', ref: 'w9', what: 'w9 finishing, for the live pause check', at: ago(0.05), by: 'dispatcher' };
  });
  assert.deepEqual(get('w1').sessionIds, [], 'the move took it off its worker');
  await sweep.run();
  const w = get('w1');
  assert.equal(w.status, 'blocked', w.log.join('\n'));
  assert.equal(w.blocked?.ref, 'w9', 'its blocker is kept');
  assert.deepEqual(woke, [], 'no resume: its blocker resumes it');
  assert.doesNotMatch(w.log.join('\n'), /closed automatically/);
  await sweep.run();
  assert.equal(get('w1').status, 'blocked', 'nor on a later pass');
});

test('w2493: w2014 as it happened: merged, moved off its worker and blocked on a time for its 7-day comparison, stays open', async (t) => {
  const { request, worker, pr, world, sweep, get, o } = setup(t);
  request('w1', { sessionIds: ['s1'], brief: 'Add the read-chain hook as a 50/50 pilot. After 7 days, compare cost per merged PR between the arms.' });
  worker('s1', { lastActivityAt: ago(8), lastResult: 'w1: still open: the 7-day comparison of the read-chain pilot is due 2026-10-31' });
  world.prs = [pr(648, { body: 'Request: w1' })];
  o.moveOff(get('w1'), 's1', 'moved: it moves to lothdesktop');
  o.ledgerEdit('w1', 'dispatcher: blocked on 10-31 16:04 UTC', (x) => {
    x.status = 'blocked';
    x.blocked = { kind: 'time', until: new Date(NOW + 3 * 86_400_000).toISOString(), what: "the read-chain pilot's 7-day comparison", at: ago(0.05), by: 'dispatcher' };
  });
  await sweep.run();
  assert.equal(get('w1').status, 'blocked', get('w1').log.join('\n'));
  // Moved and not re-blocked yet: its moved-off worker's last report still says what is left.
  request('w2', { sessionIds: ['s2'] });
  worker('s2', { lastActivityAt: ago(8), lastResult: 'w2: still open: the 7-day comparison is due 2026-10-31' });
  world.prs = [pr(648, { body: 'Request: w1' }), pr(649, { body: 'Request: w2' })];
  o.moveOff(get('w2'), 's2', 'moved: it moves to lothdesktop');
  await sweep.run();
  assert.notEqual(get('w2').status, 'done', get('w2').log.join('\n'));
  assert.match(get('w2').log.join('\n'), /PR #649 merged; still open: its worker's last report says more is coming: "w2: still open: the 7-day comparison/, "its moved-off worker's report is read");
});

test('w2493: a merged request whose worker waits on a person for it, or that is blocked after its DONE, stays open; one blocked before its DONE, or with nothing left after a move, closes', async (t) => {
  const { request, worker, pr, world, sweep, get, o } = setup(t);
  // Waiting on a person (waiting_on_person), even with a DONE line in an older report.
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastActivityAt: ago(5), lastResult: 'Merged.\nDONE: w1', waitingOn: { who: 'lothsahn', what: 'press Pause on LothLaptop', at: ago(5), request: 'w1' } });
  // Blocked by the dispatcher after its worker's DONE: a step it found left.
  request('w2', { sessionIds: ['s2'], status: 'blocked', blocked: { kind: 'machine', ref: 'm5', what: 'the M5 for the live check', at: ago(2), by: 'dispatcher' } });
  worker('s2', { lastActivityAt: ago(4), lastResult: 'Merged.\nDONE: w2' });
  // Nothing left, its worker moved off after its DONE: closes as before.
  request('w3', { sessionIds: ['s3'] });
  worker('s3', { lastActivityAt: ago(4), lastResult: 'PR #73 merged and verified.\nDONE: w3' });
  world.prs = [pr(71, { body: 'Request: w1' }), pr(72, { body: 'Request: w2' }), pr(73, { body: 'Request: w3' })];
  o.moveOff(get('w3'), 's3', 'moved: it moves to lothdesktop');
  await sweep.run();
  assert.notEqual(get('w1').status, 'done', get('w1').log.join('\n'));
  assert.match(get('w1').log.join('\n'), /its worker s1 waits on lothsahn to press Pause on LothLaptop/);
  assert.equal(get('w2').status, 'blocked', get('w2').log.join('\n'));
  assert.match(get('w2').log.join('\n'), /it is blocked on the M5 for the live check \(set by dispatcher\)/);
  assert.equal(get('w3').status, 'done', get('w3').log.join('\n'));
});

// ---------------------------------------------------------------- w631: finished requests close themselves

test('w631: a request whose only step left after the merge is a portal deploy closes once the portal runs the merge, not before; w1870: on its worker’s DONE', async (t) => {
  const { request, worker, pr, world, sweep, get, heard, o } = setup(t);
  const woke: { id: string; note: string }[] = [];
  (o as unknown as { d: { restoreWake: (id: string, note: string) => boolean } }).d.restoreWake = (id, note) => (woke.push({ id, note }), true);
  // w605 on 2026-10-07: merged, its worker waiting on the portal deploy, which the ops worker then did.
  request('w1', { sessionIds: ['s1'], title: 'Portal update no longer blocks the workers' });
  worker('s1', { lastResult: "Merged as #193. Waiting on the portal deploy, which needs lothsahn's own words." });
  world.prs = [pr(193, { repo: APP, body: 'Request: w1', sha: 'a'.repeat(40) })];
  world.portal = 'b0b0b0b';
  await sweep.checkPrs();
  assert.equal(get('w1').status, 'blocked', 'the portal does not run it yet: Blocked on the deploy (w643)');
  assert.deepEqual({ ...get('w1').blocked, at: undefined }, { kind: 'deploy', what: 'a portal deploy, after the merge', at: undefined, by: 'ledger cleanup', sha: 'b0b0b0b' });
  assert.match(get('w1').log.join('\n'), /PR #193 merged; still open: its worker's last report says more is coming[^\n]*\n.*blocked by the ledger cleanup on a portal deploy, after the merge: its only step left/);
  // Deployed: the running portal contains the merge.
  world.portal = 'c1c1c1c';
  world.ancestors.add(`${'a'.repeat(40)}:c1c1c1c`);
  // w1870: its worker's report is not a DONE, so the deploy resumes it to finish and say DONE; nothing closes.
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(get('w1').status, 'active');
  assert.deepEqual(woke.map((x) => x.id), ['s1']);
  assert.match(woke[0].note, /^w1: the deploy you waited for has happened \(the portal runs c1c1c1c\)\. Your report put a step after it: "check every done criterion of w1, finish what is left, and end with a line `DONE: w1`/);
  assert.deepEqual(await sweep.checkPrs(), [], 'resumed once, not every pass');
  assert.equal(woke.length, 1);
  worker('s1', { lastActivityAt: ago(0.1), lastResult: 'The portal runs it; the queue no longer blocks.\nDONE: w1' });
  assert.deepEqual(await sweep.checkPrs(), ['w1']);
  const w = get('w1');
  assert.equal(w.status, 'done');
  // Its DONE leaves no step after the merge: closed as merged, on that DONE.
  assert.equal(w.autoClosed?.how, 'prs');
  assert.match(w.autoClosed!.text, /^merged as #193 \(aaaaaaaaaaaa\) on 2026-10-0\d$/);
  await until('its person hears', () => heard().some((h) => /closed as done 1: w1/.test(h.text)));
});

test("w890: w889 as it happened: its report puts a check of its own after the deploy, so the deploy landing resumes the worker instead of closing the request", async (t) => {
  const { request, worker, pr, world, sweep, get, o } = setup(t);
  // The worker's check-in (Agents.waker, which needs a live session handle this test does not build).
  const woke: { id: string; note: string }[] = [];
  (o as unknown as { d: { restoreWake: (id: string, note: string) => boolean } }).d.restoreWake = (id, note) => (woke.push({ id, note }), true);
  request('w1', { sessionIds: ['s1'], title: "FF Factory can't read GitHub CI on PRs" });
  worker('s1', { status: 'stopped', lastResult: 'w1: still open: waiting on Ben to give the go-ahead for the portal deploy of 65b1d27 and to add "Actions: Read-only" to the portal\'s D7 token; then I verify a live PR read and the health check' });
  world.prs = [pr(193, { repo: APP, body: 'Request: w1', sha: 'a'.repeat(40) })];
  world.portal = 'b0b0b0b';
  await sweep.checkPrs();
  assert.equal(get('w1').status, 'blocked', 'the cleanup blocks it on the deploy, as before');
  assert.equal(get('w1').blocked?.by, 'ledger cleanup');
  // The deploy lands: not closed. Its worker is resumed (a check-in within a minute) for the step it named.
  world.portal = 'c1c1c1c';
  world.ancestors.add(`${'a'.repeat(40)}:c1c1c1c`);
  assert.deepEqual(await sweep.checkPrs(), []);
  const w = get('w1');
  assert.equal(w.status, 'active');
  assert.equal(w.blocked, undefined);
  assert.equal(w.autoClosed, undefined);
  assert.equal(woke.length, 1);
  assert.equal(woke[0].id, 's1');
  assert.match(woke[0].note, /^w1: the deploy you waited for has happened \(the portal runs c1c1c1c\)\. Your report put a step after it: "then I verify a live PR read and the health check"\. Do it now, then report\.$/);
  assert.match(w.log.at(-1)!, /^.*the deploy happened \(the portal runs c1c1c1c\); its worker s1 resumes within a minute for its step after it: then I verify a live PR read and the health check \(it was blocked on a portal deploy\)/);
});

test('w631: the deploy re-check is strict: another step left, a game-repo PR, a Part of: PR, machines not updated, or an unknown portal keep it open', async (t) => {
  const { request, worker, pr, world, sweep, get, o } = setup(t);
  const sha = (n: number) => String(n).padStart(2, '0').repeat(20);
  world.portal = 'feedfee';
  for (const n of [11, 12, 13, 14, 15]) world.ancestors.add(`${sha(n)}:feedfee`);
  // Another step besides the deploy: the paired audit.
  request('w1', { sessionIds: ['s1'], brief: 'Fix it, then run the paired determinism audit after the merge.' });
  worker('s1', { lastResult: 'Merged. Waiting on the portal deploy.' });
  // A game-repo PR: its "deploy" is not the portal's.
  request('w2', { sessionIds: ['s2'] });
  worker('s2', { lastResult: 'Merged. Waiting on the deploy.' });
  // Part of: more follows.
  request('w3', { sessionIds: ['s3'] });
  worker('s3', { lastResult: 'Merged. Waiting on the portal deploy.' });
  // Machine updates: each connected daemon must run it.
  request('w4', { sessionIds: ['s4'] });
  worker('s4', { lastResult: 'Merged as #14. Still to do: update the worker machines (beast, lothdesktop).' });
  const woke: string[] = [];
  (o as unknown as { d: { restoreWake: (id: string, note: string) => boolean } }).d.restoreWake = (id) => (woke.push(id), true);
  world.daemons = [{ id: 'beast', sha: 'beefbee' }, { id: 'lothdesktop', sha: 'd00d00d' }];
  world.ancestors.add(`${sha(14)}:beefbee`);
  world.prs = [pr(11, { repo: APP, body: 'Request: w1' }), pr(12, { body: 'Request: w2' }), pr(13, { repo: APP, body: 'Part of: w3' }), pr(14, { repo: APP, body: 'Request: w4' })];
  await sweep.checkPrs();
  // w4's only step left is the machines' update: Blocked on it (w643); the others have more left, or are not this app's.
  assert.deepEqual(['w1', 'w2', 'w3', 'w4'].map((id) => get(id).status), ['active', 'active', 'active', 'blocked']);
  assert.equal(get('w4').blocked?.ref, 'machines');
  // The last machine updates: w4 closes, naming each daemon.
  world.daemons = [{ id: 'beast', sha: 'beefbee' }, { id: 'lothdesktop', sha: 'e0e0e0e' }];
  world.ancestors.add(`${sha(14)}:e0e0e0e`);
  // w1870: its worker is resumed on the update first, and the request closes on its DONE.
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.deepEqual(woke, ['s4']);
  worker('s4', { lastActivityAt: ago(0.1), lastResult: 'Both machines run it.\nDONE: w4' });
  assert.deepEqual(await sweep.checkPrs(), ['w4']);
  assert.match(get('w4').autoClosed!.text, /^merged as #14 /);
  assert.match(get('w4').log.join('\n'), /the deploy happened \(each connected machine's daemon runs it \(beast beefbee, lothdesktop e0e0e0e\)\); its worker s4 resumes/);
  // A portal whose commit is unknown (no git, no FFSB_GIT_SHA) closes nothing.
  request('w5', { sessionIds: ['s5'] });
  worker('s5', { lastResult: 'Merged. Waiting on the portal deploy.' });
  world.prs.push(pr(15, { repo: APP, body: 'Request: w5' }));
  world.portal = undefined;
  await sweep.checkPrs();
  assert.equal(get('w5').status, 'blocked', 'not closed: Blocked on the portal deploy (w643)');
  assert.equal(get('w5').blocked?.sha, undefined, 'no commit known to compare with');
});

test('w631: a worker whose request names another (a takeover) closes that one with its DONE too, and both people hear it', async (t) => {
  const { request, worker, o, get, store } = setup(t);
  // w556 (Ben's) was left by its first worker; w604 (Lothsahn's) took it over and finished it.
  request('w556', { title: 'Windows shader warm-up', sessionIds: ['s0'] });
  worker('s0', { status: 'stopped' });
  request('w604', { title: 'Finish the Windows warm-up', requestedBy: LOTH, requesters: [LOTH], brief: 'Resume w556 now that Blender is installed.', sessionIds: ['s1'], createdAt: ago(10) });
  request('w7', { title: 'Unrelated', sessionIds: ['s9'] });
  const s1 = worker('s1', { requestedBy: LOTH });
  o.workerTurnEnded(s1, 'Warm-up lists merged as #1196 and checked in a Release player.\nDONE: w604\nDONE: w556\nDONE: w7\nLearned: nothing new');
  assert.equal(get('w604').status, 'done');
  assert.equal(get('w556').status, 'done', 'w604 names w556: its DONE closes it');
  assert.ok(get('w556').sessionIds.includes('s1'));
  assert.match(get('w556').log.join('\n'), /worker s1 said DONE for it from w604 "Finish the Windows warm-up" \(Lothsahn's\), which names w556: now one of its workers/);
  assert.equal(get('w7').status, 'active', 'a request nothing of its names stays open');
  await until('Ben hears w556 closed', () => told(store, o, BEN, '[ledger] w556').length === 1);
  await until('Lothsahn hears it too', () => told(store, o, LOTH, '[ledger] w556').length === 1);
  assert.match((told(store, o, LOTH, '[ledger] w556')[0] as { text: string }).text, /\(Ben's\) closed as done: worker s1 said DONE: w556/);
  // Named by its related ids alone works the same.
  request('w8', { sessionIds: ['s0'] });
  request('w9', { requestedBy: LOTH, requesters: [LOTH], relatedIds: ['w8'], sessionIds: ['s2'], createdAt: ago(5) });
  o.workerTurnEnded(worker('s2', { requestedBy: LOTH }), 'Both fixed.\nDONE: w9\nDONE: w8\nLearned: nothing new');
  assert.equal(get('w8').status, 'done');
});

test('w3281: a worker that holds two requests, files DONE on one through merge on green and left the other "not started", is resumed on it; still not started after that, the dispatcher places it', async (t) => {
  const { request, worker, o, get, sessions, store } = setup(t);
  o.statusAskDelayMs = 0;
  const sent: { id: string; text: string }[] = [];
  (sessions as unknown as { send: (id: string, text: string) => void }).send = (id, text) => void (id === 'ac029c0c' && sent.push({ id, text }));
  const told: string[] = [];
  t.mock.method(o, 'toDispatcher', (text: string) => void told.push(text));
  // As on 2026-11-06: ac029c0c was on w3233, and the dispatcher sent it w3236 at 21:09.
  request('w3233', { title: 'Command Core window label', sessionIds: ['ac029c0c'], links: { ac029c0c: { at: ago(3), how: 'sent' } } });
  request('w3236', { title: 'Placement hint text unreadable over the green landing bracket', sessionIds: ['ac029c0c'], links: { ac029c0c: { at: ago(2), how: 'sent' } } });
  // 22:00: it ends a turn waiting on w3233's CI (it holds its place meanwhile) with w3236 not started: not resumed yet.
  const s = worker('ac029c0c', { wakeAt: new Date(Date.now() + 20 * 60_000).toISOString() });
  o.workerTurnEnded(s, 'PR #3270 pushed, waiting on CI.\nw3233: still open: blocked on CI on PR #3270\nw3236: still open: not started');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 0, 'a worker that comes back by itself is not resumed');
  assert.equal(get('w3236').outcome, 'w3236: still open: not started');
  // 22:09: the merge-on-green pilot merges #3270 and files the report it left, which names only w3233; nothing resumes it.
  const idle = { ...s, wakeAt: undefined };
  store.putSession(idle);
  const w = get('w3233');
  w.status = 'blocked';
  w.blocked = { kind: 'ci', ref: 'Final-Factory/FinalFactory#3270', what: 'CI on PR #3270', at: ago(1), by: 'worker ac029c0c', mergeOnGreen: { head: 'abc', session: 'ac029c0c', report: 'TL;DR: the second switch reads right. PR #3270 merged on green CI.\nDONE: w3233\nLearned: nothing new' } };
  store.putWork(w);
  o.mergedOnGreen('w3233', 'its checks passed');
  assert.equal(get('w3233').status, 'done');
  await until('the worker is resumed on w3236', () => sent.length === 1);
  assert.equal(sent[0].id, 'ac029c0c');
  assert.match(sent[0].text, /You still hold w3236 "Placement hint text unreadable/);
  assert.match(get('w3236').log.at(-1)!, /resumed worker ac029c0c on w3236: it ended a turn with it not started/);
  assert.equal(get('w3236').status, 'active');
  assert.deepEqual(told, []);
  // It ends that turn without starting it again: the dispatcher is told to place it, and the worker is not resumed twice.
  o.workerTurnEnded(idle, 'Back on the Command Core stills first.\nw3236: still open: not started');
  await until('the dispatcher is told', () => told.length === 1);
  assert.match(told[0], /NOT STARTED \(w3281\): w3236 .*start_agent with work_id "w3236"/);
  assert.equal(sent.length, 1);
  // A request it did start, and a worker mid-turn, are left alone.
  request('w9', { sessionIds: ['s9'] });
  o.workerTurnEnded(worker('s9', { status: 'running' }), 'w9: still open: not started');
  request('w10', { sessionIds: ['s10'] });
  o.workerTurnEnded(worker('s10'), 'w10: still open: the paired audit');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 1);
});

test('w3248: SUPERSEDED closes a request the worker holds or names, with what covers it; anything else goes to the dispatcher', async (t) => {
  const { request, worker, o, get, store } = setup(t);
  const toDispatcher: string[] = [];
  o.toDispatcher = (text: string) => toDispatcher.push(text) > 0;
  // w3245's case: the release worker found w3254's fix fully covered by #3244, already on master.
  request('w3245', { title: 'Release 1.0.0.40', requestedBy: LOTH, requesters: [LOTH], brief: 'Ship it. FFBox fix w3254 may be in it.', sessionIds: ['s1'] });
  request('w3254', { title: 'FFBox crash fix', sessionIds: ['s0'] });
  worker('s0', { status: 'stopped' });
  request('w7', { title: 'Unrelated', sessionIds: ['s9'] });
  request('w8', { title: 'Named but someone is on it', sessionIds: ['s8'] });
  get('w3245').relatedIds = ['w8'];
  worker('s8', { status: 'idle' });
  const s1 = worker('s1', { requestedBy: LOTH });
  o.workerTurnEnded(s1, 'Release is live.\n**SUPERSEDED: w3254 by #3244, merged on master**\nSUPERSEDED: w7 by w3245\nSUPERSEDED: w8 by #3244\nSUPERSEDED: w9999 by w1\nw3245: still open: notes');
  assert.equal(get('w3254').status, 'cancelled', 'w3245 names w3254: it closes on the worker’s word');
  assert.equal(get('w3254').outcome, 'superseded by #3244, merged on master');
  assert.match(get('w3254').log.join('\n'), /closed as superseded by #3244, merged on master: worker s1 found it fully covered, from w3245 "Release 1.0.0.40" \(Lothsahn's\), which names it/);
  await until('Ben hears w3254 closed', () => told(store, o, BEN, '[ledger] w3254').length === 1);
  await until('Lothsahn hears it too', () => told(store, o, LOTH, '[ledger] w3254').length === 1);
  assert.equal(get('w7').status, 'active', 'nothing of the worker names w7: not closed on its word');
  assert.equal(get('w8').status, 'active', 'another worker is still on w8');
  assert.equal(toDispatcher.length, 2);
  assert.match(toDispatcher[0], /says w7 "Unrelated" \(Ben's, active\) is fully covered by other work: superseded by w3245\. Its word does not close it \(no request of worker s1's names it\)/);
  assert.match(toDispatcher[1], /says w8 .* superseded by #3244\. Its word does not close it \(.*s8.* is still on it\)/);
  assert.equal(get('w3245').status, 'active', 'its own request stays open: it said still open');
  // Its own request, with its PR still open: not closed until the PR is.
  request('w20', { title: 'Own one', sessionIds: ['s2'], prs: [{ repo: REPO, number: 20, url: 'u', state: 'open' } as never] });
  o.workerTurnEnded(worker('s2'), 'SUPERSEDED: w20 by w3245');
  assert.equal(get('w20').status, 'active', 'its PR is open');
  assert.match(get('w20').log.join('\n'), /not closed: PR #20 is still open/);
  get('w20').prs = [{ repo: REPO, number: 20, url: 'u', state: 'closed' } as never];
  o.workerTurnEnded(worker('s2'), 'SUPERSEDED: w20 by w3245');
  assert.equal(get('w20').status, 'cancelled');
  assert.equal(get('w20').outcome, 'superseded by w3245');
});

test('w631: a report without a DONE or still-open line is asked about once, a moment after the turn; one that says how things stand is not', async (t) => {
  const { request, worker, o, get, sweep, world } = setup(t);
  o.statusAskDelayMs = 0;
  const asked = (id: string) => get(id).log.filter((l) => /asked worker \S+ how w\d+ stands/.test(l)).length;
  // Reads finished, but no marker: asked.
  request('w1', { sessionIds: ['s1'] });
  const s1 = worker('s1');
  o.workerTurnEnded(s1, 'All done: the fix is merged into develop and the fast suite is green.');
  await until('w1 asked', () => asked('w1') === 1);
  // Not again within 6 hours, even when the answer has no line either.
  o.workerTurnEnded(s1, 'It is merged.');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(asked('w1'), 1);
  // A status line, a question, a report that says something is left, and a worker with a check-in ahead: not asked.
  request('w2', { sessionIds: ['s2'] });
  o.workerTurnEnded(worker('s2'), 'Merged #12.\nw2: still open: the nightly comparison after the merge');
  assert.equal(get('w2').outcome, 'w2: still open: the nightly comparison after the merge', 'its own line is its latest word');
  request('w3', { sessionIds: ['s3'] });
  o.workerTurnEnded(worker('s3'), 'Which of the two layouts do you want?');
  request('w4', { sessionIds: ['s4'] });
  o.workerTurnEnded(worker('s4'), 'Pushed; the remaining step is the 2-peer run.');
  request('w5', { sessionIds: ['s5'] });
  o.workerTurnEnded(worker('s5', { wakeAt: new Date(Date.now() + 20 * 60_000).toISOString() }), 'Build started; checking back in 20 minutes.');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(['w2', 'w3', 'w4', 'w5'].map(asked), [0, 0, 0, 0]);
  // Never answered: the cleanup still stalls it a day later, quoting the worker's own line when it has one.
  request('w6', { sessionIds: ['s6'], updatedAt: ago(30) });
  worker('s6', { status: 'stopped', lastActivityAt: ago(30), lastResult: 'Merged #16.\nw6: still open: waiting for the portal deploy' });
  world.prs = [];
  await sweep.run();
  assert.equal(get('w6').status, 'stalled');
  assert.match(get('w6').stalled!.reason, /its worker said: "w6: still open: waiting for the portal deploy"$/);
});

test("w631: the ops worker's DONE closes the requests its job was sent for, and only those", async (t) => {
  const { request, o, get, store } = setup(t);
  request('w1', { brief: 'Fix it, then deploy the portal.', prs: [{ repo: APP, number: 191, state: 'merged', at: ago(5), via: 'line' }] });
  request('w2', {});
  const ops = { id: 'ops-worker', kind: 'ops', title: 'Orchestration worker', status: 'idle', requestedBy: LOTH } as SessionInfo;
  const lines = o.opsTurnEnded(ops, 'Deployed: the portal runs c1c1c1c, verified by fffctl status.\nDONE: w1\nDONE: w2\nLearned: nothing new', { workIds: ['w1'], by: LOTH });
  assert.equal(get('w1').status, 'done');
  assert.match(get('w1').log.join('\n'), /closed as done: the orchestration worker said DONE: w1/);
  assert.equal(get('w2').status, 'active', 'the job was not sent for w2');
  assert.deepEqual(lines, ['DONE not accepted: w2: the job was not sent for it (ops_worker send with work_ids names the requests a job is a step of)', 'w1 closed as done on its DONE line']);
  await until('Ben and Lothsahn hear it', () => told(store, o, BEN, '[ledger] w1').length === 1 && told(store, o, LOTH, '[ledger] w1').length === 1);
  // A step after the merge the report does not cover is refused as for any worker.
  request('w3', { brief: 'Fix it, then run the paired audit after the merge.', prs: [{ repo: APP, number: 192, state: 'merged', at: ago(5), via: 'line' }] });
  assert.match(o.opsTurnEnded(ops, 'Deployed.\nDONE: w3\nLearned: nothing new', { workIds: ['w3'], by: LOTH }).join('\n'), /w3: its brief asks for a step after the merge/);
  assert.equal(get('w3').status, 'active');
});

test("w8991: w8913's sequence: the ops worker's DONE for a sub-job does not close a request its own worker still has work on, nor does the PRs-merged recheck", async (t) => {
  const { request, worker, o, get, sweep, world } = setup(t);
  const ops = { id: 'ops-worker', kind: 'ops', title: 'Orchestration worker', status: 'idle', requestedBy: BEN } as SessionInfo;
  const PROBE = 'I ran the tabs probe once on the live portal: all 25 checks passed.\nDONE: w8913\nLearned: nothing new';
  // A job sent without work_ids counts no DONE line (item 2): it reaches no request.
  request('w8913', { sessionIds: ['s1'], links: { s1: { at: ago(20), how: 'sent' } }, prs: [{ repo: APP, number: 2177, url: 'u', state: 'open' } as never] });
  const waiting = 'Please have the ops worker rerun the live tabs probe.\n\nw8913: still open: waiting on the orchestrator to rerun the live tabs probe';
  worker('s1', { status: 'idle', lastResult: waiting, lastResultAt: ago(1) });
  recordFinding(get('w8913'), 's1', waiting);
  assert.deepEqual(o.opsTurnEnded(ops, PROBE, { workIds: [], by: BEN }), []);
  assert.equal(doneOf(get('w8913'))['ops-worker'], undefined, 'no work_ids: its DONE line counts for nothing');
  // 1. Its worker waits on the orchestrator; 2. the ops worker says DONE for the job sent for w8913: its part only.
  o.opsTurnEnded(ops, PROBE, { workIds: ['w8913'], by: BEN });
  assert.equal(get('w8913').status, 'active');
  assert.match(get('w8913').log.join('\n'), /said DONE for its part; still on it: s1/);
  // The dispatcher sends s1 the follow-up w8989: it is mid-turn on that, and no longer serves w8913 (17:14 UTC).
  request('w8989', { sessionIds: ['s1'], links: { s1: { at: new Date().toISOString(), how: 'sent' } } });
  worker('s1', { status: 'running', lastResult: waiting, lastResultAt: ago(1) });
  // 3. The PRs merge, and the refused-DONE recheck runs (17:16 UTC closed it here): it stays open.
  get('w8913').prs = [{ repo: APP, number: 2177, url: 'u', state: 'merged' } as never];
  world.prs = [];
  assert.equal(o.recheckDone('w8913', 'its PRs have merged or closed since'), false);
  await sweep.run();
  assert.equal(get('w8913').status, 'active', "the ops worker's DONE does not close it while s1 has work on it");
  assert.doesNotMatch(get('w8913').log.join('\n'), /closed as done/);
  // Its own worker, stopped with only a newer report on other work in lastResult, still holds it by its last report on it.
  worker('s1', { status: 'stopped', lastResult: 'w8989: still open: CI', lastResultAt: ago(0.5) });
  assert.equal(o.recheckDone('w8913', 'its PRs have merged or closed since'), false);
  // Once its own worker says DONE, it closes.
  o.workerTurnEnded(worker('s1', { status: 'idle' }), 'The remaining items are finished.\nDONE: w8913\nLearned: nothing new');
  assert.equal(get('w8913').status, 'done');
});

test('w631: the backlog: a stalled request whose PRs name it only in their titles closes on the next pass (on its worker’s DONE, w1870); a step-only title keeps it open', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  // Ben's w165 on 2026-10-07: every PR merged on 10-02 (no Request: line then), stalled as "unsure" for days.
  request('w165', { status: 'stalled', stalled: { at: ago(48), kind: 'unsure', reason: 'its last report does not say it is done' }, sessionIds: ['s1'], createdAt: ago(130) });
  worker('s1', { status: 'stopped', lastActivityAt: ago(100), lastResult: 'Riders, Bats and beams are drawn on the ship; the two PRs are merged.\nDONE: w165' });
  request('w170', { status: 'stalled', stalled: { at: ago(48), kind: 'unsure', reason: 'x' }, createdAt: ago(130) });
  request('w186', { status: 'stalled', stalled: { at: ago(48), kind: 'unsure', reason: 'x' }, createdAt: ago(130) });
  world.prs = [
    pr(884, { title: 'Two players on one mobile station: riders, Bats and beams drawn on the ship (w165)', mergedAt: ago(120) }),
    pr(915, { title: 'A player who rides a station is hidden to everyone (w165)', mergedAt: ago(110) }),
    pr(883, { title: 'Desync report: show a construction bot\'s cargo (w170 diagnostics)', mergedAt: ago(120) }),
    pr(903, { title: 'w186: smooth-motion architecture, research and plan (docs only, do not merge yet)', mergedAt: ago(120) }),
  ];
  await sweep.run();
  assert.equal(get('w165').status, 'done');
  assert.deepEqual(get('w165').prs?.map((p) => [p.number, p.via]), [[884, 'title'], [915, 'title']]);
  assert.equal(get('w170').status, 'stalled', 'a request named inside other words is not linked');
  assert.equal(get('w186').status, 'stalled', 'a plan PR is a step: the request stays');
  assert.match(get('w186').log.join('\n'), /PR #903 merged; still open: PR #903 is one step of it/);
});

test('w631: a stalled request whose worker reported it delivered after the stall is asked for its DONE (w1870), or closes on it; one whose report predates the stall stays', async (t) => {
  const { request, worker, world, sweep, get } = setup(t);
  request('w1', { status: 'stalled', stalled: { at: ago(48), kind: 'idle', reason: 'no activity' }, sessionIds: ['s1'], updatedAt: ago(48) });
  worker('s1', { status: 'stopped', lastActivityAt: ago(10), lastResult: 'Picked it up again: the fix is merged into develop and the fast suite is green. Nothing more to do.' });
  request('w2', { status: 'stalled', stalled: { at: ago(48), kind: 'unsure', reason: 'unclear' }, sessionIds: ['s2'], updatedAt: ago(48) });
  worker('s2', { status: 'stopped', lastActivityAt: ago(60), lastResult: 'The fix is merged into develop. Nothing more to do.' });
  request('w3', { status: 'stalled', stalled: { at: ago(48), kind: 'idle', reason: 'no activity' }, sessionIds: ['s3'], updatedAt: ago(48) });
  worker('s3', { status: 'stopped', lastActivityAt: ago(10), lastResult: 'Picked it up again: the fix is merged into develop. Nothing more to do.\nDONE: w3' });
  world.prs = [];
  await sweep.run();
  assert.equal(get('w1').status, 'stalled', 'a report without a DONE closes nothing');
  assert.deepEqual(world.resumed.map((r) => r.id), ['s1'], 'its worker is asked for its DONE');
  assert.equal(get('w3').status, 'done');
  assert.match(get('w3').autoClosed!.text, /its worker's final report says it is delivered/);
  assert.equal(get('w2').status, 'stalled', 'its report was read before it stalled: a person decides');
});

test('w643: Merged, follow-up pending on a deploy is Blocked on it; another step turning up unblocks it back to its follow-up, and a week without the deploy stalls it', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t);
  world.portal = 'b0b0b0b';
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastResult: 'Merged as #193. Waiting on the portal deploy.' });
  request('w2', { sessionIds: ['s2'], status: 'blocked', blocked: { kind: 'deploy', what: 'a portal deploy, after the merge', at: ago(24 * 8), by: 'ledger cleanup', sha: 'b0b0b0b' } });
  worker('s2', { lastResult: 'Merged as #194. Waiting on the portal deploy.' });
  world.prs = [pr(193, { repo: APP, body: 'Request: w1' }), pr(194, { repo: APP, body: 'Request: w2' })];
  await sweep.checkPrs();
  assert.equal(get('w1').status, 'blocked');
  assert.equal(get('w2').status, 'stalled', 'eight days and no deploy');
  assert.deepEqual([get('w2').stalled?.kind, get('w2').stalled?.reason], ['blocked', 'blocked on a portal deploy, after the merge for 8 days: no deploy has run the merge']);
  // Its worker says the paired audit is left too: back to Merged, follow-up pending, for the cleanup's "Is it done?".
  worker('s1', { lastResult: 'Merged as #193. Still to do after the deploy: run the paired determinism audit.' });
  await sweep.checkPrs();
  assert.equal(get('w1').status, 'active');
  assert.equal(get('w1').blocked, undefined);
  assert.match(get('w1').log.join('\n'), /unblocked by the ledger cleanup: a deploy is no longer the only step left/);
});

// ---------------------------------------------------------------- w731: a reopen invalidates every DONE and PR from before it

/**
 * w712 on 2026-10-09: its worker's DONE at 01:37 was refused (a PR was still open), the PR merged, a person reopened it for
 * a new defect (the colour), and the cleanup closed it twice more on that old DONE while the worker was mid-fix.
 */
function reopenedAfterOldDone(t: Parameters<typeof setup>[0]) {
  const s = setup(t);
  const { request, worker, pr, world, sweep, o, get } = s;
  request('w1', { sessionIds: ['s1'], prs: [{ repo: REPO, number: 1, state: 'open', via: 'line' }] });
  const s1 = worker('s1');
  // DONE while PR #1 is open: refused, and kept for the re-check.
  o.workerTurnEnded(s1, 'The panel fits.\nDONE: w1\nLearned: nothing new');
  assert.match(get('w1').log.join('\n'), /said DONE, refused: PR #1 is still open/);
  // The PR merges; the cleanup closes it on that DONE (w515).
  world.prs = [pr(1, { body: 'Request: w1', createdAt: ago(50), mergedAt: ago(40) })];
  const closedFirst = sweep.checkPrs();
  const reopen = async () => {
    await closedFirst;
    assert.equal(get('w1').status, 'done');
    const ben = o.personalFor(BEN);
    ben.lastFrom = 'human';
    // The reopen, and the worker starts on the new defect.
    o.update(ben, { id: 'w1', reopen: true, note: 'The panel turned dark navy: the colour fix.' });
    worker('s1', { status: 'running' });
  };
  return { ...s, reopen, s1 };
}

test('w731: a reopened request is not closed again on its worker’s DONE from before the reopen, nor on a PR that merged before it; a new DONE closes it', async (t) => {
  const { sweep, o, get, reopen, worker } = reopenedAfterOldDone(t);
  await reopen();
  const w = get('w1');
  assert.equal(w.status, 'new');
  assert.ok(w.reopenedAt);
  assert.equal(w.done, undefined, 'the DONE from before the reopen is dropped');
  assert.deepEqual(w.prs, [], 'and so are the PR links from before it');
  assert.match(w.log.at(-1)!, /reopened \(its earlier PR #1 and DONEs no longer count/);
  // The cleanup runs: no close (the 01:43 close of w712).
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(get('w1').status, 'new');
  // Runs again with the old PR still merged and still saying Request: w1 (the 01:53 close): still no close, and no re-link.
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(get('w1').status, 'new');
  assert.deepEqual(get('w1').prs, []);
  await sweep.run();
  assert.equal(get('w1').status, 'new', 'a full pass too');
  // Not even with the worker gone: the old DONE and PR are not evidence of the reopened work.
  worker('s1', { status: 'idle', lastResult: 'Working on the colour.' });
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(get('w1').status, 'new');
  // A new DONE closes it.
  o.workerTurnEnded(worker('s1', { status: 'idle' }), 'The colour is fixed.\nDONE: w1\nLearned: the regression test in #12');
  assert.equal(get('w1').status, 'done');
  assert.match(get('w1').log.join('\n'), /closed as done: worker s1 said DONE: w1/);
});

test('w731: a reopened request closes on a PR opened after the reopen that merged', async (t) => {
  const { world, pr, sweep, get, reopen, worker } = reopenedAfterOldDone(t);
  await reopen();
  assert.deepEqual(await sweep.checkPrs(), []);
  // The worker opens the colour fix's PR and it merges; the old PR is still listed.
  const now = new Date().toISOString();
  world.prs = [pr(1, { body: 'Request: w1', createdAt: ago(50), mergedAt: ago(40) }), pr(2, { body: 'Request: w1', createdAt: now, mergedAt: now })];
  worker('s1', { status: 'idle', lastActivityAt: now, lastResult: 'Merged the colour fix.\nDONE: w1' });
  assert.deepEqual(await sweep.checkPrs(), ['w1']);
  const w = get('w1');
  assert.equal(w.status, 'done');
  assert.deepEqual(w.prs?.map((p) => p.number), [2], 'only the PR opened after the reopen is its own');
  assert.equal(w.autoClosed?.pr, 2);
});

test('w731: a request reopened twice counts only what came after its latest reopen', async (t) => {
  const { world, pr, sweep, o, get, reopen, worker } = reopenedAfterOldDone(t);
  await reopen();
  const first = new Date().toISOString();
  world.prs = [pr(2, { body: 'Request: w1', createdAt: first, mergedAt: first })];
  worker('s1', { status: 'idle', lastActivityAt: first, lastResult: 'Fixed.\nDONE: w1' });
  assert.deepEqual(await sweep.checkPrs(), ['w1'], 'the first reopen: its new PR closes it');
  await new Promise((r) => setTimeout(r, 5));
  const ben = o.personalFor(BEN);
  ben.lastFrom = 'human';
  o.update(ben, { id: 'w1', reopen: true, note: 'Still wrong on the Deck.' });
  worker('s1', { status: 'running' });
  assert.ok(get('w1').reopenedAt! > first);
  assert.deepEqual(await sweep.checkPrs(), [], 'PR #2 came before the second reopen');
  assert.equal(get('w1').status, 'new');
  await sweep.run();
  assert.equal(get('w1').status, 'new');
  // A PR after the second reopen closes it.
  const later = new Date().toISOString();
  world.prs.push(pr(3, { body: 'Request: w1', createdAt: later, mergedAt: later }));
  worker('s1', { status: 'idle', lastActivityAt: later, lastResult: 'Fixed on the Deck too.\nDONE: w1' });
  assert.deepEqual(await sweep.checkPrs(), ['w1']);
  assert.deepEqual(get('w1').prs?.map((p) => p.number), [3]);
});

test('w731: an idle reopened request is not closed on its worker’s old "delivered" report; one that reports again after the reopen is', async (t) => {
  const { request, worker, sweep, o, get } = setup(t);
  // The ledger's clock is the sweep's here: a request closed at ago(5) must not age with the wall clock (this began
  // failing at 2026-10-10T07:00Z, 7 days after NOW, when updateProblem refused to reopen a request "closed a week ago").
  (o as unknown as { now: () => Date }).now = () => new Date(NOW);
  request('w1', { sessionIds: ['s1'], status: 'done', updatedAt: ago(5) });
  worker('s1', { lastResult: 'All done. The copy is in Screenshots.', lastActivityAt: ago(5) });
  const ben = o.personalFor(BEN);
  ben.lastFrom = 'human';
  o.update(ben, { id: 'w1', reopen: true, note: 'One more defect.' });
  await sweep.run();
  assert.equal(get('w1').status, 'new', 'the report predates the reopen');
  worker('s1', { lastResult: 'All done. Fixed that too.', lastActivityAt: new Date(Date.now() + 1000).toISOString() });
  await sweep.run();
  // `now` of the sweep is fixed in the past, so this report is also "too recent": the quiet period rules, not the reopen.
  assert.notEqual(get('w1').status, 'stalled');
});

test("w1076: a usage limit on another person's account never holds a request: the dispatcher moves it; the account's own request still waits for its reset", async (t) => {
  const { request, worker, world, sweep, get, store, o, agents } = setup(t);
  (o as unknown as { d: { gatherMs: number } }).d.gatherMs = 20;
  const LIMIT = "You've hit your session limit · resets 9:40pm (America/Denver)";
  // The w1072 shape: Ben's w1 and lothsahn's w2 in Ben's worker s1 (sent there before w1076), which stopped on Ben's limit.
  request('w1', { sessionIds: ['s1'], updatedAt: ago(8), links: { s1: { at: ago(9), how: 'sent' } } });
  request('w2', { requestedBy: LOTH, requesters: [LOTH], sessionIds: ['s1'], updatedAt: ago(8), links: { s1: { at: ago(8.5), how: 'sent' } } });
  worker('s1', { lastActivityAt: ago(8), lastResult: LIMIT, ranFor: 'ben' });
  world.clear = false;
  await sweep.run();
  // lothsahn's request: not stalled on Ben's limit and not resumed in Ben's session; the dispatcher is told to move it.
  assert.equal(get('w2').status, 'active');
  assert.deepEqual(world.resumed, [], "nothing is resumed in Ben's session");
  assert.match(get('w2').log.join('\n'), /w2 runs on Lothsahn's Claude tokens, and worker s1 is on w1 "Fix w1" \(Ben's\), so its process runs on Ben's, so w2 does not wait for that limit/);
  const told = () => store.readTranscript(agents.dispatcherId).filter((e) => e.kind === 'user' && (e as { text: string }).text.includes('must not wait for that limit'));
  await until('the dispatcher is told', () => told().length === 1);
  assert.match((told()[0] as { text: string }).text, /message_agent with session_id "s1" and work_id "w2" starts one in its sandbox on Lothsahn's tokens/);
  // Ben's own request in his own session waits for his limit, as before.
  assert.equal(get('w1').status, 'stalled');
  assert.match(get('w1').stalled!.reason, /limit has not reset yet/);
  // Not told twice: the next pass stalls it, saying the dispatcher was told.
  await sweep.run();
  assert.equal(get('w2').status, 'stalled');
  assert.match(get('w2').stalled!.reason, /the dispatcher was told to give w2 a session of its own \(w1076\)/);
  assert.equal(told().length, 1);
});

test('w1076: a request taken over by another person is resumed at once when its worker stopped on the old account\'s limit', async (t) => {
  const { request, worker, world, sweep, get } = setup(t);
  const LIMIT = "You've hit your session limit · resets 9:40pm (America/Denver)";
  // Ben's request in Ben's worker, at Ben's limit; lothsahn acted on it (w1031), so its next process runs on his tokens.
  request('w1', { sessionIds: ['s1'], updatedAt: ago(8), runsFor: { userId: 'lothsahn', displayName: 'Lothsahn', at: ago(8), why: 'Lothsahn added a note' } });
  worker('s1', { lastActivityAt: ago(8), lastResult: LIMIT, ranFor: 'ben' });
  world.clear = false;
  await sweep.run();
  assert.deepEqual(world.resumed.map((r) => r.id), ['s1'], "resumed without waiting for Ben's limit");
  assert.equal(get('w1').status, 'active');
  // The same person's own limit still waits (the existing rule).
  request('w2', { sessionIds: ['s2'], updatedAt: ago(8) });
  worker('s2', { lastActivityAt: ago(8), lastResult: LIMIT, ranFor: 'ben' });
  await sweep.run();
  assert.equal(get('w2').status, 'stalled');
  assert.match(get('w2').stalled!.reason, /limit has not reset yet/);
});

// ---------------------------------------------------------------- w1870: never closed on an errored turn

/** Events at the end of a worker's transcript (its last turn), as the store keeps them. */
function lastTurn(dir: string, sessionId: string, at: string, events: { kind: 'error' | 'system' | 'result' | 'tool_result'; text: string }[]) {
  const file = path.join(dir, 'transcripts', `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = events.map((e, i) =>
    e.kind === 'result' ? { seq: 5000 + i, t: at, kind: 'result', ok: false, text: e.text, costUsd: 0, turns: 1, durationMs: 1 } : e.kind === 'tool_result' ? { seq: 5000 + i, t: at, kind: 'tool_result', toolUseId: `x${i}`, isError: true, text: e.text } : { seq: 5000 + i, t: at, ...e },
  );
  fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('w1870: the w1829 case (a fixture): the dispatcher interrupted its worker and queued it for BEAST; its merged, deployed PRs no longer close it, and its placing is left to the dispatcher', async (t) => {
  const { request, worker, pr, world, sweep, get } = setup(t, {}, Date.parse(W1829_AT.closed));
  request('w1829', { ...W1829_REQUEST, requestedBy: LOTH, requesters: [LOTH] });
  worker('17e0097f', { ...W1829_WORKER, requestedBy: LOTH });
  world.prs = W1829_PRS.map((p) => pr(p.number, { repo: p.repo, body: 'Request: w1829', createdAt: '2026-10-23T07:00:00.000Z', mergedAt: p.at, sha: p.sha }));
  world.portal = W1829_PORTAL;
  for (const sha of Object.values(W1829_MERGES)) world.ancestors.add(`${sha}:${W1829_PORTAL}`);
  assert.deepEqual(await sweep.checkPrs(), [], 'not closed: before w1870 this pass closed it, "merged as #556 …; deployed since: the portal runs 3f30ecd"');
  const w = get('w1829');
  assert.equal(w.status, 'queued');
  assert.equal(w.autoClosed, undefined);
  assert.deepEqual(world.resumed, [], 'an interrupt is no error: nothing resumes it on LothDesktop');
  assert.equal(w.errorHandled?.['17e0097f']?.how, 'left');
  assert.match(w.log.join('\n'), /not closed by the ledger cleanup \(w1870\): worker 17e0097f: its turn was interrupted on purpose \(error_during_execution\); the request is queued: the dispatcher places it again/);
  const lines = w.log.length;
  await sweep.checkPrs();
  await sweep.run();
  assert.equal(get('w1829').status, 'queued');
  assert.equal(get('w1829').log.filter((l) => /w1870/.test(l)).length, 1, 'recorded once');
  assert.ok(get('w1829').log.length <= lines + 1);
});

test('w1870: the merged-PR close and the deploy close, on an errored last turn: not closed, the worker resumed with the error and the done criteria, then escalated to its person and an operator on the same error', async (t) => {
  const { dir, request, worker, pr, world, sweep, get, store } = setup(t);
  const brief = 'Make the belts fast.\n\nDone when:\n- the belt test passes\n- a clip shows it';
  request('w1', { sessionIds: ['s1'], brief, requestedBy: LOTH, requesters: [LOTH] });
  worker('s1', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(1), lastActivityAt: ago(1), requestedBy: LOTH });
  lastTurn(dir, 's1', ago(1), [{ kind: 'error', text: 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}' }, { kind: 'result', text: 'stopped: error_during_execution' }]);
  // The deploy close: the same with this app's PR and a portal that runs it.
  request('w2', { sessionIds: ['s2'], brief: 'Fix the queue, then deploy the portal.', requestedBy: LOTH, requesters: [LOTH] });
  worker('s2', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(1), lastActivityAt: ago(1), requestedBy: LOTH });
  world.prs = [pr(11, { body: 'Request: w1' }), pr(12, { repo: APP, body: 'Request: w2', sha: 'c'.repeat(40) })];
  world.portal = 'd0d0d0d';
  world.ancestors.add(`${'c'.repeat(40)}:d0d0d0d`);
  assert.deepEqual(await sweep.checkPrs(), []);
  for (const id of ['w1', 'w2']) assert.notEqual(get(id).status, 'done', id);
  assert.deepEqual(world.resumed.map((r) => r.id).sort(), ['s1', 's2']);
  const msg = world.resumed.find((r) => r.id === 's1')!.text;
  assert.match(msg, /^\[ledger cleanup\] Your last turn on w1 "Fix w1" ended in an error, and the request is not closed: its last turn ended in error_during_execution: API Error: 500/);
  assert.match(msg, /What it is done when \(from its brief\):\n- the belt test passes\n- a clip shows it/);
  assert.match(msg, /then end with a line `DONE: w1`/);
  assert.equal(get('w1').errorHandled?.s1?.resumes, 1);
  assert.match(get('w1').log.at(-1)!, /the ledger cleanup resumed worker s1 instead of closing it \(merged as #11 /);
  // Nothing more while that turn is the latest.
  await sweep.checkPrs();
  assert.equal(world.resumed.length, 2);
  // The resumed turn ends in the same error: escalated, not resumed again.
  store.putSession({ ...store.sessions.get('s1')!, lastResultAt: ago(0.5), lastActivityAt: ago(0.5) });
  lastTurn(dir, 's1', ago(0.5), [{ kind: 'error', text: 'API Error: 500 Internal server error' }, { kind: 'result', text: 'stopped: error_during_execution' }]);
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(world.resumed.length, 2, 'not resumed a second time for the same error');
  const w = get('w1');
  assert.equal(w.status, 'question', 'waiting on input');
  assert.equal(w.flag?.kind, 'error');
  assert.deepEqual(w.flag?.for.map((r) => r.userId), ['lothsahn', 'ben'], 'its person and an operator');
  assert.match(w.flag!.text, /What failed: its last turn ended in error_during_execution.*the same error came back after the cleanup resumed it/);
  assert.match(w.flag!.text, /Last error lines:\n(- .*\n)*- API Error: 500 Internal server error\n/);
  assert.match(w.flag!.text, /What was tried: the ledger cleanup resumed worker s1 once/);
  assert.match(w.flag!.text, /The one step needed: /);
  assert.deepEqual([...(w.needsYou?.to ?? [])].sort(), ['ben', 'lothsahn'], 'both get it as [needs you]');
  assert.equal(workLiveAll([w], { session: (id) => store.sessions.get(id), now: NOW }).get('w1')?.state, 'waiting');
  // Still not closed on later passes, and not escalated twice.
  await sweep.checkPrs();
  await sweep.run();
  assert.equal(get('w1').status, 'question');
  assert.equal(get('w1').log.filter((l) => /escalated by the ledger cleanup/.test(l)).length, 1);
});

test('w11728: a worker agy left silent after its nudges is resumed once with the refusal by the five-minute pass, then escalated on the same end', async (t) => {
  const { dir, request, worker, world, sweep, get, store } = setup(t);
  // The refusal's words read as a refused tool and as a login a person gives: the worker can go another way all the same.
  const result = 'stopped: error_during_execution: (agy ended the turn with no final text after 2 nudges; last guard refusal: blocked by guard: never run gh auth login (w3784))';
  const end = (hours: number) => {
    lastTurn(dir, 's1', ago(hours), [{ kind: 'tool_result', text: 'blocked by guard: never run gh auth login (w3784)' }, { kind: 'result', text: result }]);
    return { lastResult: result, lastResultAt: ago(hours), lastActivityAt: ago(hours) };
  };
  request('w1', { sessionIds: ['s1'] });
  worker('s1', end(0.1));
  // Another error waits for the full pass, as before.
  request('w2', { sessionIds: ['s2'] });
  worker('s2', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(1), lastActivityAt: ago(1) });
  await sweep.checkPrs();
  assert.equal(world.resumed.length, 0, 'not within ten minutes of its end');
  store.putSession({ ...store.sessions.get('s1')!, ...end(0.5) });
  await sweep.checkPrs();
  await sweep.checkPrs();
  assert.deepEqual(world.resumed.map((r) => r.id), ['s1'], 'once');
  assert.match(world.resumed[0].text, /last guard refusal: blocked by guard: never run gh auth login \(w3784\)/);
  store.putSession({ ...store.sessions.get('s1')!, ...end(0.2) });
  await sweep.checkPrs();
  assert.equal(world.resumed.length, 1, 'not resumed a second time');
  assert.equal(get('w1').flag?.kind, 'error');
  assert.match(get('w1').flag!.text, /last guard refusal: blocked by guard/);
});

test('w11728: the five-minute pass leaves a worker interrupted, open or crashed after an agy silent end to the full pass', async (t) => {
  const { dir, request, worker, world, sweep, get } = setup(t);
  const lastResult = 'stopped: error_during_execution: (agy ended the turn with no final text after 2 nudges; last guard refusal: forbidden)';
  const since = { s1: { stoppedOnPurpose: true }, s2: {}, s3: { turnOpenSince: ago(0.5) }, s4: { status: 'error' as const } };
  for (const [i, [sid, extra]] of Object.entries(since).entries()) {
    lastTurn(dir, sid, ago(1), [{ kind: 'result', text: lastResult }, ...(sid === 's2' ? [{ kind: 'system' as const, text: 'Interrupted.' }] : [])]);
    request(`w${i + 1}`, { sessionIds: [sid] });
    worker(sid, { lastResult, lastResultAt: ago(1), lastActivityAt: ago(0.1), ...extra });
  }
  await sweep.checkPrs();
  assert.equal(world.resumed.length, 0);
  for (const id of ['w1', 'w2', 'w3', 'w4']) assert.deepEqual([get(id).errorHandled, get(id).flag], [undefined, undefined], id);
});

test('w1870: an error only a person can clear (a permission) is escalated at once; a refused DONE whose worker errored since is not closed on the merge', async (t) => {
  const { dir, request, worker, pr, world, sweep, get } = setup(t);
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(2), lastActivityAt: ago(2) });
  lastTurn(dir, 's1', ago(2), [{ kind: 'tool_result', text: 'remote: Permission to Final-Factory/ff-factory.git denied: refusing to allow a Personal Access Token to create or update workflow without `workflows` permission' }, { kind: 'result', text: 'stopped: error_during_execution' }]);
  // A DONE refused while its PR was open; the PR merged since, but the worker's later turn errored.
  request('w2', { sessionIds: ['s2'], done: { s2: { at: ago(6), report: 'DONE: w2' } }, prs: [{ repo: REPO, number: 22, state: 'open', via: 'line' }] });
  worker('s2', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(2), lastActivityAt: ago(2) });
  world.prs = [pr(21, { body: 'Request: w1' }), pr(22, { body: 'Request: w2' })];
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(get('w1').flag?.kind, 'error');
  assert.match(get('w1').flag!.text, /it needs a permission, which only a person can give/);
  assert.deepEqual(world.resumed.map((r) => r.id), ['s2'], `w1 is not resumed into the same refusal; w2 is resumed\n${get('w2').log.join('\n')}`);
  assert.notEqual(get('w2').status, 'done');
});

test('w1870: the full pass and "worker reported delivered" on an errored turn, and the dispatcher\'s close: none closes; the dispatcher\'s close also waits for the DONE', async (t) => {
  const { request, worker, sweep, get, o, world } = setup(t);
  request('w1', { sessionIds: ['s1'], updatedAt: ago(5) });
  worker('s1', { lastResult: 'stopped: error_max_turns', lastResultAt: ago(5), lastActivityAt: ago(5) });
  await sweep.run();
  assert.equal(get('w1').status, 'active');
  assert.deepEqual(world.resumed.map((r) => r.id), ['s1']);
  assert.throws(() => o.decide({ id: 'w1', action: 'done', note: 'looks finished' }), /w1 is not closed as done: its latest worker s1's last turn ended in an error: its last turn ended in error_max_turns/);
  request('w2', { sessionIds: ['s2'] });
  worker('s2', { lastResult: 'All done, the PR merged.' });
  assert.throws(() => o.decide({ id: 'w2', action: 'done', note: 'its PR merged on green CI' }), /its latest worker s2's last report is not a DONE for w2/);
  worker('s2', { lastResult: 'All done, the PR merged.\nDONE: w2' });
  o.decide({ id: 'w2', action: 'done', note: 'its PR merged on green CI' });
  assert.equal(get('w2').status, 'done');
  // A request no worker worked on closes on the dispatcher's word only with a reason (w4634).
  request('w3');
  assert.throws(() => o.decide({ id: 'w3', action: 'done', note: 'nothing to do' }), /no worker ever reported on w3/);
  o.decide({ id: 'w3', action: 'done', note: 'nothing to do: it repeats w1, which already merged' });
  assert.equal(get('w3').status, 'done');
});

test('w1870: an interrupt on a request nobody placed again goes to the dispatcher to place, once; a fresh error is left a few minutes; a session that cannot resume gets a fresh worker', async (t) => {
  const { request, worker, pr, world, sweep, get, o } = setup(t);
  const told: string[] = [];
  t.mock.method(o, 'toDispatcher', (text: string) => void told.push(text));
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(1), lastActivityAt: ago(1), stoppedOnPurpose: true, machineId: 'm3', machineSandbox: 'slot1' });
  request('w2', { sessionIds: ['s2'] });
  worker('s2', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(0.05), lastActivityAt: ago(0.05) });
  world.prs = [pr(11, { body: 'Request: w1' }), pr(12, { body: 'Request: w2' })];
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.deepEqual(world.resumed, [], 'neither is resumed: an interrupt is placed by the dispatcher, a fresh error waits');
  assert.equal(get('w1').errorHandled?.s1?.how, 're-placed');
  assert.match(get('w1').log.join('\n'), /worker s1 on m3\/slot1 was stopped on purpose mid-turn .*; the dispatcher is told to place it again/);
  await until('the dispatcher hears', () => told.some((x) => /RE-PLACE \(w1870\): worker s1 on m3\/slot1 was stopped on purpose mid-turn/.test(x)), 5000);
  assert.equal(get('w2').errorHandled, undefined);
  await sweep.checkPrs();
  assert.equal(get('w1').log.filter((l) => /the dispatcher is told to place it again/.test(l)).length, 1, 'once');
  // A session that cannot be resumed: a fresh worker through the dispatcher.
  request('w3', { sessionIds: ['s3'] });
  worker('s3', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(1), lastActivityAt: ago(1) });
  world.prs.push(pr(13, { body: 'Request: w3' }));
  (sweep as unknown as { d: { resume: () => void } }).d.resume = () => {
    throw new Error('no such session');
  };
  await sweep.checkPrs();
  assert.equal(get('w3').errorHandled?.s3?.how, 're-placed');
  assert.match(get('w3').log.join('\n'), /its session cannot be resumed, so the dispatcher is told to start a fresh worker/);
  assert.notEqual(get('w3').status, 'done');
});

test('w1870: an escalation is answered like any question: a note clears it and the request is open for its worker again', async (t) => {
  const { dir, request, worker, pr, world, sweep, get, o } = setup(t);
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { lastResult: 'stopped: error_during_execution', lastResultAt: ago(2), lastActivityAt: ago(2) });
  lastTurn(dir, 's1', ago(2), [{ kind: 'error', text: 'Not logged in · Please run /login' }]);
  world.prs = [pr(11, { body: 'Request: w1' })];
  await sweep.checkPrs();
  assert.equal(get('w1').flag?.kind, 'error');
  assert.match(get('w1').flag!.text, /it needs a login/);
  const ben = o.personalFor(BEN);
  // w11569: a note from the orchestrator's own turn answers nothing: the escalation waits for the person's words.
  const turnOf = (from: 'human' | 'system') => Object.defineProperty(ben, 'turnFrom', { configurable: true, get: () => from });
  turnOf('system');
  o.update(ben, { id: 'w1', note: 'Probably logged in by now.' });
  assert.equal(get('w1').flag?.kind, 'error');
  turnOf('human');
  o.update(ben, { id: 'w1', note: 'Logged in again on m3.' });
  assert.equal(get('w1').flag, undefined);
  assert.notEqual(get('w1').status, 'question');
  assert.notEqual(get('w1').status, 'done');
});

test('w1870: the last worker ending after another said DONE (w434) does not close the request when its own last turn ended in an error', async (t) => {
  const { request, worker, get, o } = setup(t);
  request('w1', { sessionIds: ['s1', 's2'], done: { s1: { at: ago(3), report: 'DONE: w1' } } });
  worker('s1', { status: 'stopped', lastResult: 'My part is in.\nDONE: w1', lastResultAt: ago(3), lastActivityAt: ago(3) });
  worker('s2', { status: 'stopped', lastResult: 'stopped: error_during_execution', lastResultAt: ago(1), lastActivityAt: ago(1) });
  o.workerEnded({ id: 's2' });
  assert.equal(get('w1').status, 'active');
  assert.match(get('w1').log.at(-1)!, /worker s2 ended; its other workers said DONE, but it stays open: its own last turn ended in an error \(its last turn ended in error_during_execution\) \(w1870\)/);
  // Ending after a normal turn still closes it on the other worker's DONE.
  worker('s2', { status: 'stopped', lastResult: 'Looked at the docs; nothing to add.', lastResultAt: ago(0.5), lastActivityAt: ago(0.5) });
  o.workerEnded({ id: 's2' });
  assert.equal(get('w1').status, 'done');
});

// w1972 (2026-10-24 02:38Z): w1945's worker 7fadacb8 had a 30-minute check-in pending and w1946's 9d3696a1 waited on
// lothsahn; beast's daemon update dropped their idle processes ("machine beast went offline"), and the ops worker's DONE
// for its deploy job closed both requests. w1962's f77f6ee0 (02:50Z, lothdesktop offline, a 25-minute check-in) the same.
const OPS = { id: 'ops-worker', kind: 'ops', title: 'Orchestration worker', status: 'idle', requestedBy: LOTH } as SessionInfo;
const DEPLOYED = 'The deploy lothsahn asked for went out and was verified, with no rollback. The portal is now on commit 32f5914798be.\nDONE: w1\nLearned: nothing new';

test("w1972: a worker that ended with work pending (a check-in, a wait on a person, a gate, a still-open report, its machine offline) keeps its request open on the ops worker's DONE", async (t) => {
  const { request, worker, get, o } = setup(t);
  const wakes = new Map<string, { at: string; note: string }>();
  (o as unknown as { d: { pendingWake: (id: string) => { at: string; note: string } | undefined } }).d.pendingWake = (id) => wakes.get(id);
  const offline = { status: 'stopped', statusDetail: 'machine beast went offline', machineId: 'beast' } as const;
  const cases: { id: string; over: Partial<SessionInfo>; req?: Partial<WorkItem>; wake?: boolean; why: RegExp }[] = [
    // w1945 as it happened: the check-in for the live check, then beast's daemon update.
    { id: 'w1', over: { ...offline, lastResult: 'w1: still open: live check of the next pair run, check-in set for 30 minutes' }, wake: true, why: /its check-in is pending \(03:00 UTC: "w1 live check"\)/ },
    // w1946 as it happened: waiting on lothsahn to join a machine.
    { id: 'w2', over: { ...offline, waitingOn: { who: 'lothsahn', what: 'join coosego-desktop as a play-only machine', at: ago(1) } }, why: /it waits on lothsahn/ },
    { id: 'w3', over: { status: 'stopped', lastResult: 'Pushed.' }, req: { status: 'blocked', blocked: { kind: 'ci', ref: `${APP}#609`, what: 'CI on #609', at: ago(1), by: 's3' } as WorkItem['blocked'] }, why: /the request is blocked on ci Final-Factory\/ff-factory#609/ },
    { id: 'w4', over: { status: 'stopped', lastResult: 'Merged #610.\nw4: still open: waiting on lothsahn to join the desktop' }, why: /its last report says "w4: still open: waiting on lothsahn to join the desktop"/ },
    // w1962 as it happened: stopped by lothdesktop going offline, with nothing else on record.
    { id: 'w5', over: { status: 'stopped', statusDetail: 'machine lothdesktop went offline', machineId: 'lothdesktop', lastResult: 'Checking the bench lock.' }, why: /it was stopped because lothdesktop went offline, not on purpose/ },
  ];
  for (const c of cases) {
    const sid = `s${c.id.slice(1)}`;
    request(c.id, { sessionIds: [sid], ...c.req });
    // Alive between turns when the ops worker says DONE: that records its part only (w434), as on 02:34.
    worker(sid, { status: 'idle' });
    o.opsTurnEnded(OPS, DEPLOYED.replace('w1', c.id), { workIds: [c.id], by: LOTH });
    assert.equal(get(c.id).status, c.req?.status ?? 'active', `${c.id}: the ops worker's DONE alone does not close it`);
    if (c.wake) wakes.set(sid, { at: '2026-10-24T03:00:00.000Z', note: `${c.id} live check` });
    // Then its process ends (the daemon update): not closed, and the log says what is pending.
    worker(sid, c.over);
    o.workerEnded({ id: sid });
    assert.equal(get(c.id).status, c.req?.status ?? 'active', `${c.id}: a worker with work pending did not finish it`);
    assert.match(get(c.id).log.at(-1)!, new RegExp(`worker ${sid} ended; its other workers said DONE, but it stays open: ${sid} still has work on it: ${c.why.source} \\(w1972\\)`));
  }
  // Its own DONE later closes it as usual.
  wakes.delete('s1');
  o.workerTurnEnded(worker('s1', { status: 'idle' }), 'The pair run started both legs in one placement.\nDONE: w1\nLearned: nothing new');
  assert.equal(get('w1').status, 'done');
});

test("w1972: the ops worker's DONE for its job never closes a request on its own worker ending, whatever that worker left", async (t) => {
  const { request, worker, get, o } = setup(t);
  // w1962's order: the worker was already stopped by lothdesktop going offline, with a check-in pending, when the ops DONE came.
  (o as unknown as { d: { pendingWake: (id: string) => { at: string; note: string } | undefined } }).d.pendingWake = (id) => (id === 's1' ? { at: '2026-10-24T03:15:00.000Z', note: 'w1 lock check' } : undefined);
  request('w1', { sessionIds: ['s1'] });
  worker('s1', { status: 'stopped', statusDetail: 'machine lothdesktop went offline', machineId: 'lothdesktop', lastResult: 'w1: still open: cannot close yet, the release-lock check is next' });
  o.opsTurnEnded(OPS, DEPLOYED, { workIds: ['w1'], by: LOTH });
  assert.equal(get('w1').status, 'active', 'a stopped worker with a check-in pending is still on it');
  assert.match(get('w1').log.join('\n'), /the orchestration worker said DONE for its part; still on it: s1$/m);
  // A worker that ended with nothing pending and no DONE of its own: the ops worker's DONE is still not the request's.
  request('w2', { sessionIds: ['s2'] });
  worker('s2', { status: 'idle' });
  o.opsTurnEnded(OPS, DEPLOYED.replace('w1', 'w2'), { workIds: ['w2'], by: LOTH });
  worker('s2', { status: 'stopped', lastResult: 'Read the logs.' });
  o.workerEnded({ id: 's2' });
  assert.equal(get('w2').status, 'active');
  assert.match(get('w2').log.at(-1)!, /worker s2 ended; only the orchestration worker said DONE, for its job, so it stays open for its own worker's DONE \(w1972\)/);
  // A worker stopped on purpose with nothing pending, beside another worker's DONE, still closes it (w434).
  request('w3', { sessionIds: ['s3', 's4'] });
  worker('s4', { status: 'idle' });
  o.workerTurnEnded(worker('s3'), 'My part is in.\nDONE: w3\nLearned: nothing new');
  worker('s4', { status: 'stopped', stoppedOnPurpose: true, statusDetail: 'machine beast went offline', machineId: 'beast', lastResult: 'Looked; nothing to add.' });
  o.workerEnded({ id: 's4' });
  assert.equal(get('w3').status, 'done');
});

// ---------------------------------------------------------------- w3708: a pair leg that goes on without DONE after the host's
// w3523 (2026-11-08): host leg c5e722b7 reported "For w3498:" and said DONE at 11:06 UTC; client leg 4f65cc5c then ended six
// times over 5 h without DONE, each logged "4f65cc5c still has work on it: the request is blocked on worker 4f65cc5c", and
// the request stayed Blocked on it until an orchestrator closed it by hand at about 20:00 UTC.

const HOST_DONE = 'TL;DR: the join desync happens on master too.\nFor w3498: run A (2550d7945b) forked at the client join, heartbeat 32 of epoch 1; run B did not run.\nDONE: w3523\nLearned: nothing new';

/** w3523 as it stood at 11:06 UTC: a cross-OS pair run for w3498, Blocked on the client leg by the host's own report (w2476). */
function w3523(h: ReturnType<typeof setup>, over: Partial<WorkItem> = {}) {
  const woke: { id: string; note: string }[] = [];
  const o = h.o as unknown as { now: () => Date; d: { restoreWake: (id: string, note: string) => boolean }; toDispatcher: (text: string) => void };
  o.d.restoreWake = (id, note) => (woke.push({ id, note }), true);
  const told: string[] = [];
  o.toDispatcher = (text) => void told.push(text);
  h.request('w3523', {
    title: 'Pair run for w3498: w3498 control: join-time desync on PR #3375 head vs its master parent',
    status: 'blocked',
    sessionIds: ['c5e722b7', '4f65cc5c'],
    pair: { legs: 2, for: 'w3498', crossOs: 'Mac host vs Windows client', started: { at: ago(10), legs: [{ session: 'c5e722b7', sandbox: 'm5/slot3' }, { session: '4f65cc5c', sandbox: 'lothdesktop/slot3' }] } },
    blocked: { kind: 'worker', ref: '4f65cc5c', what: "worker 4f65cc5c's part (its DONE or final report)", at: ago(9.5), by: 'worker c5e722b7', reported: 'c5e722b7@1' } as WorkItem['blocked'],
    ...over,
  });
  h.worker('c5e722b7', { status: 'idle' });
  h.worker('4f65cc5c', { status: 'idle', lastResult: 'Built the run B player.\nw3523: still open: run B client waits on the host leg', lastResultAt: ago(1) });
  return { woke, told, o };
}

test('w3708: w3523 as it happened: the host leg said DONE, then the client leg kept ending without DONE: it is told the run is over, asked once more, then the run closes on the host report', async (t) => {
  const h = setup(t);
  const { woke, o } = w3523(h);
  o.now = () => new Date(NOW);
  h.o.workerTurnEnded(h.worker('c5e722b7', { status: 'idle' }), HOST_DONE);
  const w = h.get('w3523');
  assert.notEqual(w.status, 'done', 'the client leg is still alive and on it');
  assert.equal(w.blocked, undefined, "the host's wait on the client leg ends with the host's DONE");
  assert.notEqual(w.status, 'blocked');
  assert.deepEqual(woke.map((x) => x.id), ['4f65cc5c'], 'the client leg hears the run is over');
  assert.match(woke[0].note, /the host leg c5e722b7 filed its report and said DONE .*the run is over.*"DONE: w3523"/);
  // 11:11 UTC: it ends with its still-open line: asked once to wrap up, and the request stays open.
  h.worker('4f65cc5c', { status: 'stopped', lastResult: 'w3523: still open: run B client waits on the host leg', lastResultAt: new Date(NOW + 5 * 60_000).toISOString() });
  o.now = () => new Date(NOW + 5 * 60_000);
  h.o.workerEnded({ id: '4f65cc5c' });
  assert.notEqual(h.get('w3523').status, 'done');
  assert.deepEqual(woke.map((x) => x.id), ['4f65cc5c', '4f65cc5c']);
  assert.match(woke[1].note, /This is the only reminder/);
  assert.match(h.get('w3523').log.at(-1)!, /leg 4f65cc5c went on without DONE after the host leg c5e722b7 said DONE .*asked it once to wrap up and say DONE \(w3708\)/);
  // The same end logged twice (15:57 UTC had two): no turn since the ask, so nothing more.
  h.o.workerEnded({ id: '4f65cc5c' });
  assert.notEqual(h.get('w3523').status, 'done');
  assert.equal(woke.length, 2, 'asked once only');
  // 12:11 UTC: it ran a turn after the ask and ended again without DONE: closed on the host's report, its state noted.
  h.worker('4f65cc5c', { status: 'stopped', lastResult: 'w3523: still open: run B client waits on the host leg', lastResultAt: new Date(NOW + 65 * 60_000).toISOString() });
  o.now = () => new Date(NOW + 65 * 60_000);
  h.o.workerEnded({ id: '4f65cc5c' });
  const done = h.get('w3523');
  assert.equal(done.status, 'done');
  assert.match(done.outcome!, /^TL;DR: the join desync happens on master too\. \(Leg 4f65cc5c did not say DONE after the host's DONE and one reminder: it ended with work still pending: its last report says "w3523: still open: run B client waits on the host leg"\.\)$/);
  assert.match(done.log.join('\n'), /closed as done: the host leg c5e722b7 said DONE and leg 4f65cc5c went on without DONE after one reminder \(w3708\)/);
  assert.equal(woke.length, 2);
});

test('w3708: a leg that never ends its turn (or ends it on short check-ins) is asked once an hour after the host DONE, and the run closes an hour after that', async (t) => {
  const h = setup(t);
  const { woke, o } = w3523(h);
  o.now = () => new Date(NOW - 3 * 3_600_000);
  h.o.workerTurnEnded(h.worker('c5e722b7', { status: 'idle' }), HOST_DONE);
  h.worker('4f65cc5c', { status: 'running' });
  assert.equal(woke.length, 1);
  // Under the hour since the host's DONE: nothing.
  o.now = () => new Date(NOW - 2.5 * 3_600_000);
  assert.equal(h.o.pairLegsOverdue('w3523'), false);
  // Past it: asked once.
  o.now = () => new Date(NOW - 1.5 * 3_600_000);
  assert.equal(h.o.pairLegsOverdue('w3523'), true);
  assert.equal(woke.length, 2);
  assert.match(woke[1].note, /This is the only reminder/);
  assert.match(woke[1].note, /no DONE 90 min after the host's DONE/);
  assert.notEqual(h.get('w3523').status, 'done');
  // The 5-minute ledger pass, an hour after the ask: the run closes on the host's report.
  o.now = () => new Date(NOW);
  await h.sweep.checkPrs();
  assert.equal(h.get('w3523').status, 'done');
  assert.match(h.get('w3523').outcome!, /Leg 4f65cc5c did not say DONE after the host's DONE and one reminder: no DONE 180 min after the host's DONE/);
});

test("w3708: where the host's report cannot close the run (a pull request still open), the jam goes to the dispatcher once, never left Blocked on the leg", async (t) => {
  const h = setup(t);
  const { woke, told, o } = w3523(h, { prs: [{ repo: REPO, number: 77, url: `https://github.com/${REPO}/pull/77`, state: 'open' }] as WorkItem['prs'] });
  o.now = () => new Date(NOW);
  h.o.workerTurnEnded(h.worker('c5e722b7', { status: 'idle' }), HOST_DONE);
  h.worker('4f65cc5c', { status: 'stopped', lastResult: 'w3523: still open: run B client', lastResultAt: new Date(NOW + 60_000).toISOString() });
  o.now = () => new Date(NOW + 2 * 60_000);
  h.o.workerEnded({ id: '4f65cc5c' });
  assert.equal(woke.length, 2);
  h.worker('4f65cc5c', { status: 'stopped', lastResult: 'w3523: still open: run B client', lastResultAt: new Date(NOW + 10 * 60_000).toISOString() });
  o.now = () => new Date(NOW + 11 * 60_000);
  h.o.workerEnded({ id: '4f65cc5c' });
  assert.notEqual(h.get('w3523').status, 'done');
  assert.equal(told.length, 1);
  assert.match(told[0], /Pair run w3523 .* is jammed: its host leg c5e722b7 said DONE .*cannot close it: PR #77 is still open/);
  assert.match(h.get('w3523').log.at(-1)!, /so the dispatcher decides \(w3708\)/);
  // Again, by an end or the pass: the dispatcher is not told twice.
  h.worker('4f65cc5c', { status: 'stopped', lastResultAt: new Date(NOW + 20 * 60_000).toISOString() });
  h.o.workerEnded({ id: '4f65cc5c' });
  o.now = () => new Date(NOW + 5 * 3_600_000);
  h.o.pairLegsOverdue('w3523');
  assert.equal(told.length, 1);
});

// ---------------------------------------------------------------- w2140: a deploy held on red CI reaches its waiters

test('w2140: w2116 as it happened: the auto-deploy held on red master CI turns "Blocked on beast\'s update" into "deploy held: master CI failed" and resumes the worker that merged it, once', async (t) => {
  const { request, worker, store, get, o } = setup(t);
  const woke: { id: string; note: string }[] = [];
  (o as unknown as { d: { restoreWake: (id: string, note: string) => boolean } }).d.restoreWake = (id, note) => (woke.push({ id, note }), true);
  // w2116 at 09:25Z: its PR #682 merged as 5a1909756, its worker c7bfc9f0 blocked on beast's update.
  const SHA = '5a1909756' + 'e'.repeat(31);
  request('w2116', {
    requestedBy: LOTH,
    requesters: [LOTH],
    status: 'blocked',
    sessionIds: ['c7bfc9f0'],
    prs: [{ repo: APP, number: 682, state: 'merged', at: ago(1), sha: SHA }],
    blocked: { kind: 'deploy', ref: 'beast', what: "beast's update", at: ago(1), by: 'worker c7bfc9f0', sha: '3acc3147' },
  });
  worker('c7bfc9f0', { requestedBy: LOTH });
  // Another request blocked on a portal deploy, whose worker is not the merge's: it hears, its worker is not resumed.
  request('w9', { status: 'blocked', sessionIds: ['s9'], blocked: { kind: 'deploy', what: 'the next portal deploy', at: ago(0.5), by: 'worker s9', sha: '3acc3147' } });
  worker('s9');
  const text = 'deploy held: master CI failed on 5a1909756 (Windows tests: failure)';
  const heardDeploy = (who: Requester) => store.readTranscript(o.personalFor(who).info.id).filter((e) => e.kind === 'user' && e.from === 'system' && e.text.includes(text));
  const r = o.deployHeld({ sha: SHA, text, prs: [682], repo: APP });
  assert.deepEqual(r, { told: ['w2116', 'w9'], resumed: ['c7bfc9f0'] });
  const live = workLiveAll([get('w2116'), get('w9')], { session: (id) => store.sessions.get(id), now: NOW });
  assert.equal(live.get('w2116')?.state, 'blocked', 'still blocked: only a deploy clears it');
  assert.match(live.get('w2116')?.why ?? '', /^deploy held: master CI failed on 5a1909756 \(Windows tests: failure\) \(since [^)]*\): beast's update/);
  assert.match(live.get('w9')?.why ?? '', /^deploy held: master CI failed on 5a1909756/);
  assert.deepEqual(woke.map((x) => x.id), ['c7bfc9f0'], 'the worker that merged it, to fix the master failure');
  assert.match(woke[0].note, /^\[portal deploy held\] deploy held: master CI failed on 5a1909756 \(Windows tests: failure\)\..*merged pull request #682, of w2116\..*gh run list --commit 5a1909756/);
  await until('its person hears', () => heardDeploy(LOTH).length === 1);
  await until("w9's person hears", () => heardDeploy(BEN).length === 1);
  // The auto-deploy says it on every pass while it holds: nobody is told or resumed again.
  assert.deepEqual(o.deployHeld({ sha: SHA, text, prs: [682], repo: APP }), { told: [], resumed: [] });
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(heardDeploy(LOTH).length, 1, 'once, not on every poll');
  assert.equal(woke.length, 1);
  assert.equal(get('w2116').blocked?.held?.text, text);
});

test('w2140: with no worker of the merge left, the blocked worker is resumed instead', async (t) => {
  const { request, worker, get, o } = setup(t);
  const woke: string[] = [];
  (o as unknown as { d: { restoreWake: (id: string, note: string) => boolean } }).d.restoreWake = (id) => (woke.push(id), true);
  request('w5', { status: 'blocked', sessionIds: ['s5'], blocked: { kind: 'deploy', what: 'the next portal deploy', at: ago(0.5), by: 'worker s5', sha: '3acc3147' } });
  worker('s5');
  const text = 'deploy held: master CI failed on 5a1909756 (Windows tests: failure)';
  assert.deepEqual(o.deployHeld({ sha: '5a1909756' + 'e'.repeat(31), text, prs: [682], repo: APP }), { told: ['w5'], resumed: ['s5'] });
  assert.deepEqual(woke, ['s5']);
  assert.equal(get('w5').status, 'blocked');
});

// w2566: w2542 moved off its worker e6d3dfe1, stopped on LothLaptop, which was then paused from its tray; c278888e on biscuit
// said DONE at 17:00Z on 2026-10-29, and the request stayed open 3 hours "still on it: e6d3dfe1", a message to it held for
// LothLaptop, until an orchestrator closed it by hand.
function awayWorld(t: Parameters<typeof setup>[0], pause: boolean) {
  const s = setup(t);
  s.store.putMachine({ id: 'lothlaptop', host: 'lothlaptop', purpose: 'unused', status: 'ready', online: false, repoPath: '/r', home: '/h', portalUrl: 'http://x', sessionIds: [], createdAt: '', ...(pause ? { pause: { paused: true, reason: 'manual', since: ago(2) } } : { lastSeen: ago(10) }) } as never);
  const held = (id: string) => (s.sessions as unknown as { queue: QueuedSend[] }).queue.push({ uuid: `q-${id}`, id, text: 'carry on', from: 'orchestrator', at: ago(2), why: 'lothlaptop is paused from its tray app', on: 'machine' });
  return { ...s, held };
}

for (const pause of [true, false]) {
  test(`w2566: a worker stopped on a ${pause ? 'paused' : 'offline'} computer no longer holds a request open once another worker said DONE: it is taken off and its held message dropped`, (t) => {
    const { request, worker, o, get, sessions, held } = awayWorld(t, pause);
    request('w1', { sessionIds: ['e6d3dfe1', 'c278888e'] });
    worker('e6d3dfe1', { status: 'stopped', machineId: 'lothlaptop', machineSandbox: 'slot1', lastResult: 'w1: still open: paused on lothlaptop; branch sandbox/slot1-w1 pushed' });
    held('e6d3dfe1');
    o.workerTurnEnded(worker('c278888e', { machineId: 'biscuit', machineSandbox: 'slot1' }), 'Report r2 is filed and PR #2817 merged.\nDONE: w1\nLearned: nothing new');
    const w = get('w1');
    assert.equal(w.status, 'done', w.log.join('\n'));
    assert.deepEqual(w.sessionIds, ['c278888e']);
    assert.ok(w.movedOff?.['e6d3dfe1'], 'e6d3dfe1 is recorded as moved off');
    assert.match(w.log.join('\n'), new RegExp(`taken off worker e6d3dfe1: it is stopped and lothlaptop is ${pause ? 'paused' : 'offline'}.*worker c278888e said DONE for its part`));
    assert.doesNotMatch(w.log.join('\n'), /still on it: e6d3dfe1/);
    assert.equal(sessions.queued().filter((q) => q.id === 'e6d3dfe1').length, 0, 'its held message is dropped');
  });
}

// w2959: PR #810's rollout dropped each daemon for about 10 s (lothdesktop at 12:40:14 UTC on 2026-11-03), and the w2566 sweep
// took every worker stopped there off w2895, the legs 62d26939, eecab11b and ed655ee7 started at 12:39 among them. They ran on
// once it was back, refused "you are not on w2895". A drop within the blip grace is no away computer.
test('w2959: a daemon drop of seconds (its update) takes no worker off a request, even after another worker said DONE', (t) => {
  const { store, request, worker, o, get } = awayWorld(t, false);
  const m = store.machines.get('lothlaptop')!;
  store.putMachine({ ...m, lastSeen: new Date(Date.now() - 10_000).toISOString() } as never);
  request('w1', { sessionIds: ['00b524a7', '62d26939', 'eecab11b'] });
  worker('62d26939', { status: 'stopped', machineId: 'lothlaptop', machineSandbox: 'slot1', lastResult: '' });
  worker('eecab11b', { status: 'stopped', machineId: 'lothlaptop', machineSandbox: 'slot2', lastResult: '' });
  o.workerTurnEnded(worker('00b524a7', { machineId: 'biscuit', machineSandbox: 'slot1' }), 'Row M1.2b merged.\nDONE: w1\nLearned: nothing new');
  o.workerEnded({ id: '62d26939' });
  const w = get('w1');
  assert.deepEqual([...w.sessionIds].sort(), ['00b524a7', '62d26939', 'eecab11b'], `the bug: "taken off worker 62d26939: it is stopped and lothlaptop is offline"\n${w.log.join('\n')}`);
  assert.doesNotMatch(w.log.join('\n'), /taken off worker/);
});

test('w2566: a worker stopped on a running computer with work still open on it keeps holding the request after another DONE', (t) => {
  const { request, worker, o, get, agents, held } = awayWorld(t, false);
  // lothlaptop is online and not paused: s1's open work there is not stale.
  (agents as unknown as { machines: { links: Map<string, unknown> } }).machines.links.set('lothlaptop', {});
  request('w1', { sessionIds: ['s1', 's2'] });
  worker('s1', { status: 'stopped', machineId: 'lothlaptop', lastResult: 'w1: still open: the soak test runs until 18:00' });
  held('s1');
  o.workerTurnEnded(worker('s2', { machineId: 'biscuit' }), 'My part is in.\nDONE: w1\nLearned: nothing new');
  assert.equal(get('w1').status, 'active');
  assert.match(get('w1').log.join('\n'), /still on it: s1$/m);
});

test('w2566: a new worker started over the pause wait of one stopped on its paused computer takes the request off it', (t) => {
  const { request, worker, o, get, sessions, held } = awayWorld(t, true);
  request('w1', { sessionIds: ['e6d3dfe1'], status: 'blocked', blocked: { kind: 'machine', ref: 'lothlaptop', what: "lothlaptop's pause", at: ago(2), by: 'worker e6d3dfe1' } as never });
  worker('e6d3dfe1', { status: 'stopped', machineId: 'lothlaptop', machineSandbox: 'slot1', lastResult: 'w1: still open: paused on lothlaptop' });
  held('e6d3dfe1');
  const c = worker('c59d84ed', { status: 'running', machineId: 'lothdesktop', machineSandbox: 'slot2' });
  o.linkWorker('w1', c, 'started worker c59d84ed in lothdesktop/slot2', { overrideGate: 'lothsahn: "w1 should move to LothDesktop"' });
  const w = get('w1');
  assert.deepEqual(w.sessionIds, ['c59d84ed']);
  assert.equal(w.status, 'active');
  assert.ok(w.movedOff?.['e6d3dfe1']);
  assert.match(w.log.join('\n'), /taken off worker e6d3dfe1: a new worker, c59d84ed, took w1 on while it is stopped and lothlaptop is paused/);
  assert.equal(sessions.queued().filter((q) => q.id === 'e6d3dfe1').length, 0);
  // Its DONE alone closes it now.
  o.workerTurnEnded(worker('c59d84ed', { machineId: 'lothdesktop' }), 'Done.\nDONE: w1\nLearned: nothing new');
  assert.equal(get('w1').status, 'done');
});

test('w4067: a worker sent a request it never names in a report (its brief lost in a crash) is resumed on it; still never named, the dispatcher hears', async (t) => {
  const { request, worker, o, get, sessions } = setup(t);
  o.statusAskDelayMs = 0;
  const sent: string[] = [];
  (sessions as unknown as { send: (id: string, text: string) => void }).send = (id, text) => void (id === '055030a2' && sent.push(text));
  const told: string[] = [];
  t.mock.method(o, 'toDispatcher', (text: string) => void told.push(text));
  // As on 2026-11-13: 055030a2 was on w4036; the dispatcher sent it w4048 at 08:18, the minute its Claude Code crashed.
  request('w4036', { title: 'FFU M1.54b', sessionIds: ['055030a2'], links: { '055030a2': { at: ago(3), how: 'sent' } } });
  request('w4048', { title: 'FFU M1.54c', sessionIds: ['055030a2'], links: { '055030a2': { at: ago(1), how: 'sent' } } });
  // A request it named in an earlier report is one it started: never resumed for a report that leaves it out.
  request('w4001', { title: 'Started earlier', sessionIds: ['055030a2'], links: { '055030a2': { at: ago(4), how: 'sent' } }, findings: [{ at: ago(2), by: '055030a2', text: 'w4001: still open: the bench run' }] });
  const s = worker('055030a2');
  // 08:22: its turn ends on a report of w4036 alone.
  o.workerTurnEnded(s, 'TL;DR: w4036 (M1.54b) is merged as ffu #727 on green CI.\nDONE: w4036\nLearned: nothing new');
  await until('the worker is resumed on w4048', () => sent.length === 1);
  assert.match(sent[0], /You still hold w4048 "FFU M1.54c"/);
  assert.doesNotMatch(sent[0], /w4001/);
  assert.match(get('w4048').log.at(-1)!, /resumed worker 055030a2 on w4048/);
  // Its next turn still leaves it out: the dispatcher is told, and it is not resumed twice.
  o.workerTurnEnded(s, 'Tidied the bench notes.\nw4001: still open: the bench run');
  await until('the dispatcher is told', () => told.length === 1);
  assert.match(told[0], /NOT STARTED \(w3281\): w4048 /);
  assert.equal(sent.length, 1);
});

test('w4067: a turn that names none of its requests (an answer to its person) is no report, and resumes nothing', async (t) => {
  const { request, worker, o, sessions } = setup(t);
  o.statusAskDelayMs = 0;
  const sent: string[] = [];
  (sessions as unknown as { send: (id: string, text: string) => void }).send = (id, text) => void (id === 'e2e0001' && sent.push(text));
  request('w16', { title: 'Live view', sessionIds: ['e2e0001'], links: { e2e0001: { at: ago(1), how: 'sent' } } });
  // As in e2e/live.spec.ts: the worker's first turn ends "Echo: Hello"; a resume would take the live view's note meant for its person.
  o.workerTurnEnded(worker('e2e0001'), 'Echo: Hello');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sent.filter((x) => /You still hold/.test(x)).length, 0);
});

test('w8545: a request whose last report says "handed to worker X" while X is off it and nobody else holds it is flagged once; not while X is on it', async (t) => {
  const { request, worker, sweep, get, store } = setup(t);
  t.mock.method(console, 'warn', () => undefined);
  // w8487 at 00:02Z on 2026-12-06: moved off c25439db (beast) to 1d9bd364 (m3), taken off 1d9bd364 by the w2079 move for the
  // stand-down session 454c2019, which then ended "handed to worker 1d9bd364".
  const report = 'I stood down.\n\nw8487: still open: handed to worker 1d9bd364 on m3; PR #1868 (ffu) is open.';
  request('w8487', {
    sessionIds: ['454c2019'],
    movedOff: { c25439db: ago(12.4), '1d9bd364': ago(12) },
    links: { '454c2019': { at: ago(12.2), how: 'sent' } },
    rescueSessions: { '454c2019': ago(12.2) },
    findings: [{ at: ago(11.9), by: '454c2019', text: report }],
    updatedAt: ago(11.9),
  });
  worker('454c2019', { status: 'stopped', lastActivityAt: ago(11.9), lastResult: report });
  worker('1d9bd364', { status: 'stopped', lastActivityAt: ago(12) });
  await sweep.run();
  const flagged = () => get('w8487').log.filter((l) => /ledger cleanup: its last report \(worker 454c2019, .*\) says it was handed to worker 1d9bd364, but 1d9bd364 is not on it \(moved off .*\) and no other worker holds it \(w8545\)/.test(l));
  assert.equal(flagged().length, 1, get('w8487').log.join('\n'));
  await sweep.run();
  assert.equal(flagged().length, 1, 'told once per report');

  // The worker it names is on it: nothing to flag.
  request('w2', { sessionIds: ['aaaa1111', 'bbbb2222'], links: { aaaa1111: { at: ago(12), how: 'sent' }, bbbb2222: { at: ago(12), how: 'sent' } }, findings: [{ at: ago(11.9), by: 'aaaa1111', text: 'w2: still open: handed to worker bbbb2222' }], updatedAt: ago(11.9) });
  worker('aaaa1111', { status: 'stopped', lastActivityAt: ago(11.9) });
  worker('bbbb2222', { status: 'stopped', lastActivityAt: ago(11.9) });
  await sweep.run();
  assert.ok(!get('w2').log.some((l) => /w8545/.test(l)), 'another worker holds it');
  store.flush();
});

test('w8545: handedAway reads only the request\'s own still-open line, and only a hand-over it starts with', () => {
  const at = '2026-12-06T00:02:00.000Z';
  const req = (id: string, text: string, on: string[] = []) => ({ id, findings: [{ at, by: '454c2019', text }], sessionIds: ['454c2019', ...on], links: Object.fromEntries(['454c2019', ...on].map((s) => [s, { at: '2026-12-06T00:00:00.000Z', how: 'sent' as const }])), rescueSessions: { '454c2019': '2026-12-06T00:00:00.000Z' }, movedOff: (on.length ? {} : { '1d9bd364': '2026-12-06T00:00:40.000Z' }) as Record<string, string> });
  const to = (id: string, text: string, on?: string[]) => handedAway(req(id, text, on))?.to;
  assert.equal(to('w8487', 'Stood down.\n\nw8487: still open: handed to worker 1d9bd364 on m3'), '1d9bd364');
  assert.equal(to('w8487', 'w8487: still open: handed over to the new worker on m3 (1d9bd364).'), '1d9bd364');
  assert.equal(to('w8487', '**w8487: still open:** handed it back to `1d9bd364`.'), '1d9bd364');
  assert.equal(to('w8487', 'NOT DONE: w8487 handed off to worker 1d9bd364'), '1d9bd364');
  assert.equal(to('w8487', 'w8487: still open: it was handed to worker 1d9bd364 (w2544 move)'), '1d9bd364', 'a rule id beside it');
  assert.equal(to('w8487', 'Stood down and handed over to the new worker on m3 (1d9bd364).'), undefined, 'no still-open line: no hand-over');
  assert.equal(to('w1', 'w1: DONE: merged.\n\nw2: still open: handed to worker 1d9bd364'), undefined, 'another request\'s hand-over');
  assert.equal(to('w2', 'w1: DONE: merged.\n\nw2: still open: handed to worker 1d9bd364'), '1d9bd364');
  for (const said of ['not handed to worker 1d9bd364 yet', 'should be handed to worker 1d9bd364', 'will be handed to worker 1d9bd364', 'if it is handed to worker 1d9bd364, it goes on', 'was it handed to worker 1d9bd364?', 'handed to whom? 1d9bd364 is gone', 'handed over to me from worker 1d9bd364', 'handed to this session by 1d9bd364', 'waiting on CI.', 'handed to the build of 20261206.']) {
    assert.equal(to('w8487', `w8487: still open: ${said}`), undefined, said);
  }
  assert.equal(to('w8487', 'w8487: still open: handed to worker 1d9bd364', ['1d9bd364']), undefined, 'that worker is on it');
  assert.equal(handedOnTo('w8487: still open: handed to worker 1d9bd364', 'w8487'), '1d9bd364');
  // w8500's stand-down session 1972c6ad, 00:01Z on 2026-12-06: "moved to" and "passed to" hand over as "handed to" does.
  assert.equal(handedOnTo('w8500: still open: moved to worker e85161c5 on m3; this BEAST session is standing down', 'w8500'), 'e85161c5');
  assert.equal(handedOnTo('w8500: still open: passed it on to worker e85161c5', 'w8500'), 'e85161c5');
  assert.equal(handedOnTo('w8487: still open: handed to worker 1d9bd364 on m3. It merges after CI.', 'w8487'), '1d9bd364', 'a later sentence is not read');
  for (const said of ['moved to me from worker e85161c5', 'should be moved to worker e85161c5', 'not moved to worker e85161c5', 'moved to m3; waiting on CI', 'passed to worker e85161c5 for review', 'handed to worker e85161c5 once its computer is back', 'handed to worker e85161c5, if it comes back', 'handed to worker e85161c5? not sure', "moved to e85161c5's branch", 'handed to worker e85161c5 on m3 when it frees up']) {
    assert.equal(handedOnTo(`w8500: still open: ${said}`, 'w8500'), undefined, said);
  }
});

test('w8545 review 6: handedAway counts a reporter still on the request only when it is a rescue session', () => {
  const at = '2026-12-06T00:02:00.000Z';
  const base = { id: 'w8487', findings: [{ at, by: '454c2019', text: 'w8487: still open: handed to worker 1d9bd364' }], sessionIds: ['454c2019'], links: { '454c2019': { at, how: 'sent' as const } }, movedOff: { '1d9bd364': at } as Record<string, string> };
  assert.equal(handedAway(base), undefined, 'a worker placed any other way holds it');
  assert.equal(handedAway({ ...base, rescueSessions: { '454c2019': at } })?.to, '1d9bd364');
});

test('w8545 review 7: the hand-over flag waits while another worker with work left holds the request, while the reporter is mid-turn, and while it is queued', async (t) => {
  const { request, worker, sweep, get, store } = setup(t);
  t.mock.method(console, 'warn', () => undefined);
  const report = 'w9: still open: handed to worker 1d9bd364 on m3';
  const base = (id: string, extra: Record<string, unknown> = {}) => request(id, {
    sessionIds: ['454c2019', ...((extra.sessionIds as string[]) ?? [])],
    movedOff: { '1d9bd364': ago(12) },
    rescueSessions: { '454c2019': ago(12.2) },
    links: { '454c2019': { at: ago(12.2), how: 'sent' }, cccc3333: { at: ago(12.2), how: 'sent' } },
    findings: [{ at: ago(11.9), by: '454c2019', text: report.replace('w9', id) }],
    updatedAt: ago(11.9),
    ...extra,
  });
  worker('1d9bd364', { status: 'stopped', lastActivityAt: ago(12) });
  worker('cccc3333', { status: 'stopped', lastActivityAt: ago(11.9) });
  // w8662 (d): the reporter is stopped here, so only cccc3333 (on it, no DONE) keeps the flag off; before, the reporter was
  // mid-turn for w9 as well, and that alone kept it off, so this case proved nothing about the other worker.
  worker('454c2019', { status: 'stopped', lastActivityAt: ago(11.9) });
  base('w9', { sessionIds: ['454c2019', 'cccc3333'] });
  await sweep.run();
  assert.ok(!doneOf(get('w9'))['cccc3333'], 'cccc3333 has work left: no DONE of its own');
  assert.ok(!get('w9').log.some((l) => /w8545/.test(l)), 'another worker with work left holds it');
  base('w13', { sessionIds: ['454c2019', 'cccc3333'], prs: [{ repo: REPO, number: 9, state: 'open' }], done: { cccc3333: { at: ago(11.95), report: 'w13: DONE: my part is in PR #9' } } });
  await sweep.run();
  assert.ok(get('w13').log.some((l) => /w8545/.test(l)), 'the control: one that said DONE for its part does not hold it');
  worker('454c2019', { status: 'running', lastActivityAt: ago(11.9) });
  base('w10');
  await sweep.run();
  assert.ok(!get('w10').log.some((l) => /w8545/.test(l)), 'the reporter is mid-turn');
  worker('454c2019', { status: 'stopped', lastActivityAt: ago(11.9) });
  base('w11', { status: 'queued' });
  await sweep.run();
  assert.ok(!get('w11').log.some((l) => /w8545/.test(l)), 'queued');
  base('w12');
  await sweep.run();
  assert.ok(get('w12').log.some((l) => /w8545/.test(l)), 'the control: flagged');
  store.flush();
});

test('w8545 review 7: a rescue session lets go only on the plain form a stand-down writes', () => {
  const to = (line: string) => plainHandOverTo(`Stood down.\n\n${line}`, 'w8500');
  for (const line of ['w8500: still open: moved to worker e85161c5 on m3; this BEAST session is standing down', 'w8500: still open: handed to worker e85161c5 on m3', 'w8500: still open: handed to worker e85161c5.', 'w8500: still open: handed to worker e85161c5 (w2544 move)', 'w8500: still open: passed it on to worker e85161c5']) {
    assert.equal(to(line), 'e85161c5', line);
  }
  for (const line of ['w8500: still open: passed to worker e85161c5 to rerun the Mac tests on beta; I merge after', 'w8500: still open: moved to worker e85161c5 on m3 but it never picked the fix up, so I keep it', 'w8500: still open: handed to worker e85161c5; back to me after its review', 'w8500: still open: handed to worker e85161c5 for testing', 'w8500: still open: handed to worker e85161c5 on m3; I push the rest next turn', 'w8500: still open: handed to worker e85161c5 once its computer is back']) {
    assert.equal(to(line), undefined, line);
  }
});

test('w8661 (review 8): the plain form takes the stand-down lines workers write, markdown and first person included, and still refuses the ones that keep the work', () => {
  const to = (line: string) => plainHandOverTo(`Stood down.\n\n${line}`, 'w8500');
  for (const line of [
    '**w8500: still open: handed to worker e85161c5 on m3**',
    'w8500: still open: handed to worker **e85161c5** on m3',
    'w8500: still open: handed to worker e85161c5**; standing down',
    'w8500: still open: handed to worker e85161c5 on m3; I am standing down',
    "w8500: still open: handed to worker e85161c5 on m3; I'm standing down",
    'w8500: still open: handed to worker e85161c5; my session ends here',
    'w8500: still open: handed to worker e85161c5; we stand down',
    'w8500: still open: handed to worker e85161c5 on m3 and this session stands down',
    'w8500: still open: moved to worker e85161c5 by the w2079 move; standing down',
    'w8500: still open: handed to worker e85161c5 on the Mac',
    'w8500: still open: handed to worker e85161c5 on m3 now',
    'w8500: still open: handed to worker e85161c5 [w2544]',
    'w8500: still open: handed to worker e85161c5 on m3: it has the branch',
    'w8500: still open: handed to worker e85161c5 -- standing down',
    'w8500: still open: handed to worker e85161c5!',
    'w8500: still open: handed to worker e85161c5, i.e. the m3 worker',
  ]) assert.equal(to(line), 'e85161c5', line);
  for (const line of [
    'w8500: still open: passed to worker e85161c5; merge after its PASS',
    'w8500: still open: passed to worker e85161c5, to rerun the Mac tests, then the merge here',
    'w8500: still open: passed to worker e85161c5; this BEAST session merges after',
    'w8500: still open: passed to worker e85161c5 to rerun the Mac tests on beta; I merge after',
    'w8500: still open: moved to worker e85161c5 on m3 but it never picked the fix up, so I keep it',
    'w8500: still open: handed to worker e85161c5; back to me after its review',
    'w8500: still open: handed to worker e85161c5 for testing',
    'w8500: still open: handed to worker e85161c5 on m3; I push the rest next turn',
  ]) assert.equal(to(line), undefined, line);
});

test('w8661 (review 8): handedAway reads a rescue session still on the request by the release\'s own test, so a line that keeps the work is no hand-over', () => {
  const at = '2026-12-06T00:02:00.000Z';
  const base = { id: 'w8487', sessionIds: ['454c2019'], links: { '454c2019': { at, how: 'sent' as const } }, movedOff: { '1d9bd364': at } as Record<string, string>, rescueSessions: { '454c2019': at } };
  assert.equal(handedAway({ ...base, findings: [{ at, by: '454c2019', text: 'w8487: still open: passed to worker 1d9bd364 to rerun the Mac tests; I merge after' }] }), undefined);
  assert.equal(handedAway({ ...base, findings: [{ at, by: '454c2019', text: 'w8487: still open: handed to worker 1d9bd364 on m3' }] })?.to, '1d9bd364');
});

test('w8662 (b, review 7 M21): a worker moved off and later linked back is on the request, so a rescue session handing to it is no hand-over to flag', () => {
  const at = (m: number) => new Date(Date.parse('2026-12-06T00:00:00.000Z') + m * 60_000).toISOString();
  const base = { id: 'w8487', findings: [{ at: at(3), by: '454c2019', text: 'w8487: still open: handed to worker 1d9bd364 on m3' }], rescueSessions: { '454c2019': at(1) }, movedOff: { '1d9bd364': at(2) } as Record<string, string> };
  // Taken off at 00:02 and not back: flagged.
  assert.equal(handedAway({ ...base, sessionIds: ['454c2019'], links: { '454c2019': { at: at(1), how: 'sent' as const } } })?.to, '1d9bd364');
  // Linked again at 00:02:30 (its movedOff entry still there, older than its link): on it, nothing to flag.
  assert.equal(handedAway({ ...base, sessionIds: ['454c2019', '1d9bd364'], links: { '454c2019': { at: at(1), how: 'sent' as const }, '1d9bd364': { at: at(2.5), how: 'linked' as const } } }), undefined);
  // Listed again by a merge but its link older than its move: still off it (offSince), so flagged.
  assert.equal(handedAway({ ...base, sessionIds: ['454c2019', '1d9bd364'], links: { '454c2019': { at: at(1), how: 'sent' as const }, '1d9bd364': { at: at(0), how: 'linked' as const } } })?.to, '1d9bd364');
});

test('w8662: a long report keeps its tail, so the still-open line a hand-over is read from survives the cut (FINDING_TAIL)', () => {
  const at = '2026-12-06T00:02:00.000Z';
  const w = { id: 'w8487', title: 't', brief: 'b', sessionIds: ['454c2019'], links: { '454c2019': { at, how: 'sent' as const } }, movedOff: { '1d9bd364': at } as Record<string, string>, rescueSessions: { '454c2019': at } } as unknown as WorkItem;
  const findings = Array.from({ length: 80 }, (_, i) => `${i + 1}. A finding of a long review, with its file and line and what it means for the change under review.`).join('\n');
  const report = `TL;DR: stood down.\n\n${findings}\n\nw8487: still open: handed to worker 1d9bd364 on m3`;
  assert.ok(report.length > FINDING_CHARS, `long enough to be cut: ${report.length}`);
  recordFinding(w, '454c2019', report);
  const kept = w.findings!.at(-1)!;
  assert.ok(kept.text.length <= FINDING_CHARS);
  assert.ok(kept.text.startsWith('TL;DR: stood down.'), 'the head stays');
  assert.equal(kept.chars, report.length);
  assert.equal(handedAway(w)?.to, '1d9bd364', kept.text.slice(-200));
});

test('PR #2042 review: the kept tail keeps the still-open line when a long Learned line follows it, or when it is long itself', () => {
  const at = '2026-12-06T00:02:00.000Z';
  const findings = Array.from({ length: 80 }, (_, i) => `${i + 1}. A finding of a long review, with its file and line and what it means for the change under review.`).join('\n');
  const cases = {
    'a long Learned line after it': `TL;DR: stood down.\n\n${findings}\n\nw8487: still open: handed to worker 1d9bd364 on m3\nLearned: ${'a lesson '.repeat(95)}`,
    'a long still-open line': `TL;DR: stood down.\n\n${findings}\n\nw8487: still open: handed to worker 1d9bd364 on m3, ${'with a long account of why '.repeat(35)}`,
  };
  for (const [name, report] of Object.entries(cases)) {
    const w = { id: 'w8487', title: 't', brief: 'b', sessionIds: ['454c2019'], links: { '454c2019': { at, how: 'sent' as const } }, movedOff: { '1d9bd364': at } as Record<string, string>, rescueSessions: { '454c2019': at } } as unknown as WorkItem;
    recordFinding(w, '454c2019', report);
    const kept = w.findings!.at(-1)!;
    assert.ok(kept.text.length <= FINDING_CHARS, name);
    assert.ok(kept.text.startsWith('TL;DR: stood down.'), name);
    assert.equal(handedAway(w)?.to, '1d9bd364', `${name}: ${kept.text.slice(-300)}`);
  }
});

test('w11194: a turn that says DONE is kept on the session for its temp folder; a refused one, a cancelled request, a close by hand and a reopen keep the check', async (t) => {
  const { request, worker, o, store } = setup(t);
  const may = (id: string) => mayErase(store.sessions.get(id), store.work, Date.now() + 31 * 60_000);
  const told = { eraseTold: true } as const;
  /** Two turns never end in the same millisecond, as they can here. */
  const ended: typeof o.workerTurnEnded = (...a) => {
    for (const from = Date.now(); Date.now() === from; );
    o.workerTurnEnded(...a);
  };
  request('w1', { sessionIds: ['s1'], prs: [] });
  request('w2', { sessionIds: ['s1'], prs: [] });
  const s1 = worker('s1', told);
  ended(s1, 'First one merged.\nDONE: w1\nLearned: nothing new');
  assert.deepEqual(s1.saidDone?.on.sort(), ['w1', 'w2']);
  assert.equal(may('s1'), false, 'w2 is still open');
  ended(s1, 'Second one merged.\nDONE: w2\nLearned: nothing new');
  assert.equal(may('s1'), true, 'both closed on its own DONE');
  ended(s1, 'I looked at one more thing.');
  assert.equal(s1.saidDone, undefined, 'a later turn with no DONE');
  assert.equal(may('s1'), false);

  request('w3', { sessionIds: ['s3'], prs: [{ repo: REPO, number: 12, state: 'open', via: 'line' }] });
  ended(worker('s3', told), 'Done.\nDONE: w3\nLearned: nothing new');
  assert.equal(may('s3'), false, 'refused: its pull request is open');
  const w3 = store.work.get('w3')!;
  assert.equal(w3.done?.s3?.refused, true);
  w3.status = 'done';
  store.putWork(w3);
  assert.equal(may('s3'), false, 'closed by hand after its DONE was refused');

  request('w8', { sessionIds: ['s8'], prs: [{ repo: REPO, number: 13, state: 'open', via: 'line' }] });
  ended(worker('s8', told), 'Done.\nDONE: w8\nLearned: nothing new');
  store.work.get('w8')!.prs![0]!.state = 'merged';
  assert.equal(o.recheckDone('w8', 'its pull request merged'), true);
  assert.equal(may('s8'), true, 'the DONE that was refused closed it after all');

  request('w9', { sessionIds: ['s9'], prs: [] });
  const s9 = worker('s9', told);
  ended(s9, 'The follow-up is half written, not pushed.\nw9: still open: the follow-up');
  ended(s9, 'Merged on green CI.\nDONE: w9\nLearned: nothing new', { mergedOnGreen: true });
  assert.equal(store.work.get('w9')!.status, 'done');
  assert.equal(may('s9'), false, 'a report left for the merge is not its last turn');

  // Its DONE was refused, and its next turn says that request is still open beside a DONE on another.
  request('w10', { sessionIds: ['s10'], prs: [{ repo: REPO, number: 14, state: 'open', via: 'line' }] });
  request('w11', { sessionIds: ['s10'], prs: [] });
  const s10 = worker('s10', told);
  ended(s10, 'Done.\nDONE: w10\nLearned: nothing new');
  ended(s10, 'w10: still open: the test is half written, not pushed\nDONE: w11\nLearned: nothing new');
  assert.equal(store.work.get('w11')!.status, 'done');
  store.work.get('w10')!.prs![0]!.state = 'merged';
  o.recheckDone('w10', 'its pull request merged');
  store.putWork({ ...store.work.get('w10')!, status: 'done' });
  assert.equal(store.work.get('w10')!.done?.s10?.doubt, true);
  assert.equal(may('s10'), false, 'it said itself that work is left');

  // The same on a request it shares, closed later by the other worker's DONE.
  request('w12', { sessionIds: ['s12', 's13'], prs: [] });
  request('w13', { sessionIds: ['s12'], prs: [] });
  worker('s13', told);
  const s12 = worker('s12', told);
  ended(s12, 'My part.\nDONE: w12\nLearned: nothing new');
  assert.notEqual(store.work.get('w12')!.status, 'done');
  ended(s12, 'w12: still open: one file is not pushed\nDONE: w13\nLearned: nothing new');
  ended(store.sessions.get('s13')!, 'The rest.\nDONE: w12\nLearned: nothing new');
  assert.equal(store.work.get('w12')!.status, 'done');
  assert.equal(may('s12'), false, 'closed by the other worker');
  assert.equal(may('s13'), true);

  request('w14', { sessionIds: ['s14'], prs: [] });
  ended(worker('s14', told), 'You ask me to end with:\n> DONE: w14\nThe work is not pushed.');
  assert.equal(may('s14'), false, 'a DONE it only quoted');
  for (const [i, line] of ['- > DONE: w15', '`DONE: w15`', '> LEG DONE: w15'].entries()) {
    const sid = `s15${i}`;
    request('w15', { sessionIds: [sid], prs: [] });
    ended(worker(sid, told), `You ask me to end with:\n${line}\nThe work is not pushed.`);
    store.putWork({ ...store.work.get('w15')!, status: 'done' });
    assert.equal(may(sid), false, line);
  }

  request('w4', { sessionIds: ['s4'], prs: [] });
  request('w5', { sessionIds: ['s4'], prs: [], status: 'cancelled' });
  ended(worker('s4', told), 'Done.\nDONE: w4\nLearned: nothing new');
  assert.equal(may('s4'), false, 'its other request was cancelled');

  request('w6', { sessionIds: ['s6'], prs: [] });
  ended(worker('s6', told), 'w6: still open: blocked on CI');
  const w6 = store.work.get('w6')!;
  w6.status = 'done';
  store.putWork(w6);
  assert.equal(may('s6'), false, 'closed by somebody else');

  request('w7', { sessionIds: ['s7'], prs: [] });
  const s7 = worker('s7', told);
  ended(s7, 'Merged.\nDONE: w7\nLearned: nothing new');
  assert.equal(may('s7'), true);
  const w7 = store.work.get('w7')!;
  o.update(o.personalFor(BEN), { id: 'w7', reopen: true, note: 'It is back.' });
  assert.equal(may('s7'), false, 'reopened');
  w7.status = 'done';
  store.putWork(w7);
  assert.equal(may('s7'), false, 'closed again by hand: the DONE before the reopen no longer counts');
});

/** w11742: a portal's place among the ledgers, as its config says it, and the numbers both ledgers used (w11590). */
const FF_NUMBERS = { from: 100_000, to: 199_999, both: { above: 11_499, upTo: 11_548 } };
const asCell = (cfg: Config, project = 'final-factory') => void ((cfg as { cellMode?: unknown }).cellMode = { project });
const asHub = (cfg: Config, store: Store) => {
  (cfg as { hub?: unknown }).hub = { finalFactoryCell: true };
  store.numberRule = { taken: () => [FF_NUMBERS] };
  store.usedTwice = (id) => usedTwice(id, FF_NUMBERS.both, false);
};
/** Final-Factory/ff-factory#2912 as it was: made for the main portal's w11540. */
const PR2912 = { repo: APP, url: `https://github.com/${APP}/pull/2912`, title: 'fffctl cell status shows own memory apart from file cache (w11540)', body: 'What it does.\n\nRequest: w11540', head: 'w11540-status-own-memory' };

test("w11742: w11540 as it happened: held, never started, one merged PR of the other ledger's w11540, then released: it stays open and is placed", async (t) => {
  const k = await setupOnMachine(t);
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  k.store.workSeq = 11_539;
  await k.call(k.chat(BEN).info, 'request_work', { title: 'Clean up the old asset path', brief: 'Remove the deprecated duplicate asset loader.' });
  await k.call(k.dispatcher().info, 'decide_work', { id: 'w11540', action: 'block', note: 'Held.', blocker: { kind: 'lock', ref: 'lothsahn-go', what: 'lothsahn says when' } });
  const w = () => k.store.work.get('w11540')!;
  assert.deepEqual([w().status, w().blocked?.kind, w().sessionIds.length], ['blocked', 'lock', 0], JSON.stringify(w()));

  // The portal is Final Factory's own, and #2912 merged after the request was filed.
  const cfg = { ...k.cfg, cellMode: { project: 'final-factory' } } as unknown as Config;
  takeCellNumbers(k.store, FF_NUMBERS, true);
  const merged: PrRecord = { ...PR2912, number: 2912, base: 'main', state: 'merged', createdAt: at(1), mergedAt: at(36), sha: '7'.repeat(40) };
  const sweep = new LedgerSweep({ cfg, store: k.store, orchestrators: k.o, repos: async () => [REPO, APP], prs: async () => [merged], viewPr: async () => undefined, resume: () => undefined, limitsClear: () => true, appRepo: async () => APP, portalSha: () => undefined, daemons: () => [], contains: async () => undefined, now: () => Date.now() + 60 * 60_000 });
  t.after(() => sweep.close());
  assert.deepEqual(await sweep.checkPrs(), []);
  assert.equal(w().status, 'blocked', 'held');

  k.cfg.orchestrator.autoDispatch = 'live';
  k.o.unblock('w11540', 'lothsahn said go');
  assert.deepEqual(await sweep.checkPrs(), [], 'released: not closed');
  await until('a worker on w11540', () => w().status === 'active' && w().sessionIds.length === 1);
  assert.deepEqual([w().autoClosed, w().prs], [undefined, undefined]);
});

test("w11742: a number both ledgers used counts only in the PR's own ledger, unless this request's own worker opened the PR", async (t) => {
  const { store, sweep, world, request, worker, pr, opened, get, cfg } = setup(t);
  asCell(cfg);
  takeCellNumbers(store, FF_NUMBERS, true);
  world.prs = [
    pr(2912, PR2912),
    pr(31, { repo: APP, title: 'A page (w11541)' }),
    pr(12, { body: 'Request: w11542' }),
    pr(33, { repo: APP, body: 'Request: w11499' }),
    pr(34, { repo: APP, body: 'Request: w100001' }),
    pr(35, { body: 'Request: w11543' }),
  ];
  const app = { repo: APP, state: 'open' as const, via: 'line' as const };
  // The other ledger's PRs, one already stored on it: the link goes, and the request's own PR still closes it.
  request('w11540', { prs: [{ ...app, number: 2912 }] });
  request('w11541');
  request('w11542', { prs: [{ ...app, number: 90 }] });
  request('w11499');
  request('w100001');
  worker('s1');
  request('w11543', { sessionIds: ['s1'] });
  assert.deepEqual((await sweep.checkPrs()).sort(), ['w100001', 'w11499', 'w11542'], 'its own repo, or a number only one ledger used: a PR that names it closes it, with no worker too');
  assert.equal(get('w11540').prs, undefined);
  assert.match(get('w11540').log.join('\n'), /no longer linked: Final-Factory\/ff-factory#2912, which names another ledger's w11540/);
  assert.equal(get('w11541').prs, undefined, 'nor by its title');
  assert.deepEqual(get('w11542').prs!.map((p) => p.number), [12], "another ledger's open PR holds nothing open");
  assert.deepEqual(get('w11543').prs!.map((p) => p.number), [35]);
});

test("w11742: a worker's own PR in the other ledger's repo still counts", async (t) => {
  const { store, dir, sweep, world, request, worker, pr, get, cfg } = setup(t);
  asCell(cfg);
  takeCellNumbers(store, FF_NUMBERS, true);
  worker('s1', { lastResult: 'Merged.\n\nDONE: w11540', lastResultAt: ago(39) });
  request('w11540', { sessionIds: ['s1'] });
  world.prs = [pr(2912, PR2912)];
  const lines = [
    { seq: 1, t: ago(50), kind: 'tool_use', toolUseId: 'a', name: 'Bash', input: { command: 'gh pr create --fill' } },
    { seq: 2, t: ago(50), kind: 'tool_result', toolUseId: 'a', isError: false, text: PR2912.url },
  ];
  fs.mkdirSync(path.join(dir, 'transcripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcripts', 's1.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  assert.deepEqual(await sweep.checkPrs(), ['w11540']);
  assert.deepEqual(get('w11540').prs!.map((p) => p.number), [2912]);
});

test("w11746: a worker's own PR opened with ff-pr push in the other ledger's repo counts too", async (t) => {
  const { store, dir, sweep, world, request, worker, pr, get, cfg } = setup(t);
  asCell(cfg);
  takeCellNumbers(store, FF_NUMBERS, true);
  worker('s1', { lastResult: 'Merged.\n\nDONE: w11540', lastResultAt: ago(39) });
  request('w11540', { sessionIds: ['s1'] });
  world.prs = [pr(2912, PR2912)];
  const lines = [
    { seq: 1, t: ago(50), kind: 'tool_use', toolUseId: 'a', name: 'Bash', input: { command: 'ff-pr push --base main --title x --body-file b.md' } },
    { seq: 2, t: ago(50), kind: 'tool_result', toolUseId: 'a', isError: false, text: `ff-pr: opened ${PR2912.url}` },
  ];
  fs.mkdirSync(path.join(dir, 'transcripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcripts', 's1.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  assert.deepEqual(await sweep.checkPrs(), ['w11540']);
  assert.deepEqual(get('w11540').prs!.map((p) => p.number), [2912]);
});

test("w11742: the main portal's w11540 is not closed by a game PR that names Final Factory's", async (t) => {
  const { store, sweep, world, request, pr, get, cfg } = setup(t);
  asHub(cfg, store);
  request('w11540');
  request('w11600');
  world.prs = [pr(7001, { title: 'Audit fixes (w11540)', body: 'Request: w11540' }), pr(7002, { body: 'Request: w11600' })];
  assert.deepEqual(await sweep.checkPrs(), ['w11600']);
  assert.equal(get('w11540').status, 'active');
  world.prs.push(pr(2912, PR2912));
  assert.deepEqual(await sweep.checkPrs(), ['w11540'], 'its own PR closes it');
});

test("w11742: a project's portal decides on this app's PRs only once it knows its numbers", async (t) => {
  const { store, sweep, world, request, pr, cfg } = setup(t);
  asCell(cfg, 'lens-scout');
  request('w10');
  request('w200001');
  request('w12');
  world.prs = [pr(41, { repo: APP, body: 'Request: w10' }), pr(42, { repo: APP, body: 'Request: w200001' }), pr(43, { body: 'Request: w12' })];
  assert.deepEqual(await sweep.checkPrs(), ['w12'], "its own repo's PR needs no numbers");
  takeCellNumbers(store, { from: 200_000, to: 299_999 }, false);
  assert.deepEqual(await sweep.checkPrs(), ['w200001'], 'w10 is the main portal’s number too');
});
