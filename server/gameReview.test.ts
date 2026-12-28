/** w11793: the rules of the game review (server/gameReview.ts), the pull request reader and the gates a worker's merge passes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkItem, WorkSourceKind } from '../shared/types.ts';
import { askedIn, changeOf, gameFiles, mergeVerdict, plainTitle, readGameReview, recordOther, recordReview, reviewOf, reviewOfWork, wordsAskFor, type Known } from './gameReview.ts';
import { readGamePr, UNLISTED } from './gameReviewMerge.ts';
import { asksGameReview, gameGate, gameReviewRefusal } from '../machine/gameReviewGate.ts';
import { TOKEN_ENV } from '../machine/daemonRpc.ts';

const GAME = 'Final-Factory/FinalFactory';
const ON = reviewOf(GAME, { [GAME]: { mode: 'on' } })!;
const T = '2026-12-28T00:00:00.000Z';
const LOTH = { userId: 'lothsahn', displayName: 'Lothsahn' };
const isLoth = (id: string) => id === 'lothsahn';
const work = (title: string, o: Partial<WorkItem> = {}): WorkItem =>
  ({ id: 'w1', title, brief: '', status: 'new', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: false, createdAt: T, updatedAt: T, sessionIds: [], overlaps: [], asks: 0, log: [], ...o }) as WorkItem;
const kind = (title: string, o: Partial<WorkItem> = {}) => changeOf(work(title, o)).kind;
const src = (k: WorkSourceKind) => ({ source: { kind: k, ref: 'x', untrusted: false } as WorkItem['source'] });
const recorded = (title: string, k: Known = {}, o: Partial<WorkItem> = {}, rule = ON) => {
  const w = work(title, o);
  recordReview(w, rule, k, isLoth, T);
  return w;
};

test('w11793: only a repository with a game review has one: FFU, other repositories and portal work are never held', () => {
  assert.equal(reviewOf('Final-Factory/ffu', undefined), undefined);
  assert.equal(reviewOf('Final-Factory/ff-factory', undefined), undefined);
  assert.equal(reviewOf(undefined, undefined), undefined);
  assert.equal(reviewOf('https://github.com/Final-Factory/FinalFactory.git', undefined)?.mode, 'warn', 'it ships in warn');
  assert.equal(reviewOf(GAME, { [GAME]: { mode: 'off' } }), undefined);
  assert.equal(reviewOfWork({ title: 'Add a ship', brief: '', ledger: 'portal' }, GAME, undefined), undefined);
  assert.equal(reviewOfWork({ title: 'Add a ship', brief: '', repo: 'Final-Factory/ffu' }, GAME, undefined), undefined);
  assert.equal(reviewOfWork({ title: 'FFU: add a ship', brief: 'In Final-Factory/ffu.' }, GAME, undefined), undefined);
  assert.equal(reviewOfWork({ title: 'Add a ship', brief: '' }, GAME, undefined)?.repo, GAME);
  assert.equal(reviewOfWork({ title: 'Add a ship', brief: '' }, 'someone/else', undefined), undefined, "another project's repository");
});

test('w11793: config gameReview is checked, and one exemption is switched by one entry', () => {
  assert.deepEqual(readGameReview('{"final-factory/finalfactory":{"mode":"on","exempt":{"desync":false}}}'), { [GAME]: { mode: 'on', exempt: { desync: false } } });
  assert.equal(readGameReview(undefined), undefined);
  for (const bad of ['no json', [], { 'Final-Factory/ffu': { mode: 'on' } }, { [GAME]: { mode: 'maybe' } }, { [GAME]: { mode: 'on', exempt: { game: true } } }, { [GAME]: { mode: 'on', extra: 1 } }]) assert.throws(() => readGameReview(bad), /gameReview is/);
  const desync = 'Fix the desync on rejoin';
  assert.equal(recorded(desync).gameReview?.held, false);
  const strict = reviewOf(GAME, { [GAME]: { mode: 'on', exempt: { desync: false } } })!;
  assert.equal(recorded(desync, {}, {}, strict).approval?.state, 'pending');
  assert.equal(recorded('Fix the crash on rejoin', {}, {}, strict).approval, undefined, 'the others stay exempt');
});

test('w11793: each exemption, by title', () => {
  const cases: [string, string][] = [
    ['Fix the crash when a freighter docks', 'crash'],
    ['The game hangs while loading a save', 'hang'],
    ['Fix a 4 s stall of the main thread on load', 'stall'],
    ['Fix the desync after a rejoin', 'desync'],
    ['Make the MP-slow-client-catchup test deterministic', 'tests'],
    ['Speed up the nightly bench script', 'tooling'],
    ['Update the README for modders', 'docs'],
    ['Refresh the reference stills of the build menu', 'stills'],
    ['Investigate why mining slows down late in the game', 'diagnosis'],
  ];
  for (const [title, want] of cases) {
    assert.equal(kind(title), want, title);
    assert.equal(recorded(title).approval, undefined, title);
  }
});

test('w11793: a change to the game is held, and so is one whose title does not say', () => {
  for (const title of ['Add a new mining ship', 'Make solar panels give more power', 'w12: Remove the ammo requester limit', '[pre-1.0] w9: Rework the build menu']) assert.equal(kind(title), 'game', title);
  assert.equal(kind('Mining ships'), 'unclear');
  for (const title of ['Add a new mining ship', 'Mining ships']) {
    const w = recorded(title);
    assert.deepEqual([w.approval?.state, w.gameReview?.held], ['pending', true], title);
    assert.match(w.approval!.why!, /^game review: /);
  }
});

test('w11793: an exempt word in passing exempts nothing', () => {
  // A ship that hangs or stalls is not the program; a crash title that adds something is more than the fix.
  assert.equal(kind('Fix ships that stall at the dock'), 'game');
  assert.notEqual(kind('Miners hang above the asteroid'), 'hang');
  assert.equal(kind('Fix the crash on load and add a new ship'), 'game');
  assert.equal(kind('Fix the requester count found by the nightly run'), 'game');
  assert.equal(kind('Add a mining ship and its tests'), 'game');
  // The brief is not read: it names crashes in passing.
  assert.equal(changeOf(work('Add a mining ship', { brief: 'This fixes a crash. Tests only.' })).kind, 'game');
});

test('w11793: the 7-day replay (w100256): a bug that "still" happens is no picture', () => {
  for (const title of [
    'Mass Driver hover card still lists Charge',
    'Escape in a station drag box still orders a move',
    'The still lists Charge',
    'Belts still drop items in the menu',
    'Pressing Escape captures the pointer',
    'Read-only mode for blueprints',
    'Play a sound when a ship docks',
    'Time the enemy waves to the music',
    'Play the tutorial and fix what breaks',
    'Verify Land mode keeps paths, then change its cursor',
    'Belts drop items since the 0.50 release',
    'Restore the camera of the 0.49 release',
    'Crash reports are sent wrongly',
    'Desync reports are never sent',
  ])
    assert.equal(recorded(title).approval?.state, 'pending', title);
  for (const title of ['A still of the build menu', 'New stills of the build menu', 'Capture the build menu at 1080p']) assert.equal(kind(title), 'stills', title);
});

test('w11793: the 7-day replay (w100256): checks, films, timings and reference pictures start, and their pull request may not change the game', () => {
  const cases: [string, string][] = [
    ['Regression check: rebuilt building settings and crafters refitted on load (#4917, #4920)', 'tests'],
    ['Regression check: ore and settings carried through upgrades', 'tests'],
    ['Guarding tests for the Hotbar and the research card', 'tests'],
    ['FF1 reference: remote mining laser (for w10657)', 'stills'],
    ['FF1 reference stills & clip of Dyson collector disc (w10443)', 'stills'],
    ['UI evidence for the crafter recipe slots', 'stills'],
    ['clip: a black hole swallowing a station', 'stills'],
    ['0.50 release (0.50.0.123) on pre-1.0 via FFBox', 'tooling'],
    ['Read-only: what the review rule would have held', 'diagnosis'],
    ['Settle by a run: which piece FF1 turns on the first tile', 'diagnosis'],
    ['Time the Unlimited frame-cap fix', 'diagnosis'],
    ['Timed A/B of the frame-cap fix', 'diagnosis'],
    ['Play the station group controls', 'diagnosis'],
    ['Record a clip of a black hole swallowing a station', 'diagnosis'],
    ['Answer Intel on the driver leak', 'diagnosis'],
    ['Verify Land mode keeps paths (#4848)', 'diagnosis'],
  ];
  for (const [title, want] of cases) {
    assert.equal(kind(title), want, title);
    const w = recorded(title);
    assert.equal(w.approval, undefined, title);
    assert.equal(mergeVerdict({ files: ['Assets/Scripts/UI/Panels/Hotbar.cs'], works: [{ w, merged: [] }], rule: ON, reviewer: isLoth }).what, 'refuse', title);
  }
});

test('w11793: FFU by its opening, FF1 when named; FFU work whose pull request changes FF1 is held at the merge', () => {
  const of = (title: string, o: Partial<WorkItem> = {}) => reviewOfWork(work(title, o), GAME, undefined)?.repo;
  assert.equal(of('FFU clean-up: drop the unused shaders', { needs: 'game' }), undefined);
  assert.equal(of('FFU and FF1: belts drop items'), GAME);
  assert.equal(of('Fix the belt speed in FF1, as FFU has it'), GAME);
  assert.equal(of('FFU and FF1: belts drop items', { repo: 'Final-Factory/ffu' }), undefined, 'a repository named is the one');
  const cfg = { [GAME]: { mode: 'on' } } as const;
  const w = work('FFU: belts drop items');
  recordOther(w, GAME, cfg, T);
  assert.deepEqual([w.gameReview?.kind, w.gameReview?.held, w.approval], ['other', false, undefined]);
  const verdict = (files: string[]) => mergeVerdict({ files, works: [{ w, merged: [] }], rule: ON, reviewer: isLoth }).what;
  assert.equal(verdict(['Assets/Scripts/Belt.cs']), 'refuse');
  assert.equal(verdict(['docs/a.md']), 'pass');
  for (const [ledger, repo] of [['portal', GAME], [undefined, 'someone/else']] as const) {
    const p = work('Tidy the dashboard', { ledger });
    recordOther(p, repo, cfg, T);
    assert.equal(p.gameReview, undefined);
  }
});

test('w11793: each source that starts by itself is a diagnosis; a run for another request is a test', () => {
  for (const k of ['nightly', 'nightly-review', 'master-batch', 'folder-save'] as WorkSourceKind[]) assert.equal(kind('Ammo requester count is wrong', src(k)), 'diagnosis', k);
  assert.equal(kind('Tonight', src('nightly-run')), 'tooling');
  assert.equal(kind('Tell the reporters', src('release')), 'tooling');
  for (const k of ['discord-bug', 'discord-request', 'ffbox-branch', 'ffbox-request'] as WorkSourceKind[]) assert.equal(recorded('Belts drop items', {}, src(k)).approval?.state, 'pending', k);
  assert.equal(kind('Timed run', { timedLeg: { for: 'w2' } as unknown as WorkItem['timedLeg'] }), 'tests');
});

test('w11793: what an orchestrator declares counts only for an unclear title', () => {
  assert.equal(changeOf(work('Mining ships'), 'tests').kind, 'tests');
  assert.equal(changeOf(work('Add a mining ship'), 'tests').kind, 'game');
});

test("w11793: a person's own words must ask for this change", () => {
  assert.ok(wordsAskFor('please add a bigger mining ship for late game', 'Add a new mining ship'));
  for (const no of [undefined, 'yes', 'go ahead with all of that', 'what is the mining ship?', "don't build the mining ship yet", 'hold off on the mining ship for now']) assert.equal(wordsAskFor(no, 'Add a new mining ship'), false, String(no));
  assert.equal(askedIn(['How are things? Please add the mining ship we discussed. Thanks!'], 'Add a new mining ship'), 'Please add the mining ship we discussed.');
  assert.equal(askedIn(['the ship list is long'], 'Add a new mining ship'), undefined, 'one shared word is chance');
  const w = recorded('Add a new mining ship', { asked: { by: 'Lothsahn', words: 'please add a mining ship' } });
  assert.deepEqual([w.approval, w.gameReview?.held, w.gameReview?.asked?.by], [undefined, false, 'Lothsahn']);
  assert.equal(plainTitle('[pre-1.0] w9513, w12: Fix it'), 'Fix it');
});

test("w11793: only a reviewer's own approval counts: an auto-approve rule's, a member's and a relayed one do not", () => {
  const by = (userId: string) => ({ approval: { state: 'approved', by: { userId, displayName: userId }, at: T } }) as Partial<WorkItem>;
  const title = 'Add a new mining ship';
  assert.equal(recorded(title, {}, by('lothsahn')).approval?.state, 'approved');
  assert.equal(recorded(title, {}, by('cara')).approval?.state, 'pending');
  assert.equal(recorded(title, { relayed: true }, by('lothsahn')).approval?.state, 'pending');
  assert.equal(recorded(title, {}, { approval: { state: 'approved', by: 'auto', at: T } }).approval?.state, 'pending');
});

test('w11793: warn records and holds nothing', () => {
  const w = work('Add a new mining ship');
  const line = recordReview(w, reviewOf(GAME, undefined)!, {}, isLoth, T);
  assert.deepEqual([w.approval, w.gameReview?.held, w.gameReview?.mode], [undefined, true, 'warn']);
  assert.match(line, /^game review: filing would hold w1 source=request kind=game /);
});

test('w11793: which files are the game', () => {
  const game = ['Assets/Scripts/Ship.cs', 'Assets/Art/ship.fbx.meta', 'Packages/manifest.json', 'ProjectSettings/QualitySettings.asset', 'Assets/Localization/en.json', 'Something/new.xyz', UNLISTED];
  const not = ['Assets/Tests/ShipTests.cs', 'Assets/TestsSlow/a.cs.meta', 'Assets/Scripts/Editor/Tool.cs', 'docs/a.md', 'specs/1/spec.md', 'scripts/bench/x.py', '.github/workflows/main.yml', 'README.md', '.gitignore', 'ValidationScenarios/MP-1.json'];
  assert.deepEqual(gameFiles([...game, ...not], ON), game);
  assert.deepEqual(gameFiles(['Assets/Scripts/FFVersion.cs', 'ProjectSettings/ProjectSettings.asset'], ON), [], 'a version bump');
  assert.deepEqual(gameFiles(['ProjectSettings/ProjectSettings.asset'], ON), ['ProjectSettings/ProjectSettings.asset']);
});

test('w11793: the merge: which requests may change the game', () => {
  const files = ['Assets/Scripts/Ship.cs'];
  const verdict = (w: WorkItem, merged: WorkItem[] = [], f = files, rule = ON) => mergeVerdict({ files: f, works: [{ w, merged }], rule, reviewer: isLoth }).what;
  const approved = { state: 'approved', by: LOTH, at: T } as WorkItem['approval'];
  assert.equal(verdict(recorded('Fix the crash when a freighter docks')), 'pass');
  assert.equal(verdict(recorded('Fix the desync on rejoin')), 'pass');
  const test1 = recorded('Make the MP-slow-client-catchup test deterministic');
  assert.equal(verdict(test1, [], ['Assets/Tests/A.cs']), 'pass', 'no game file');
  assert.equal(verdict(test1), 'refuse', 'started as tests, changes the game');
  // Relabelling the request changes nothing: the record was made at filing.
  assert.equal(verdict({ ...test1, title: 'Fix the crash when a freighter docks' }), 'refuse');
  assert.equal(verdict({ ...test1, approval: approved }), 'pass');
  assert.equal(verdict({ ...test1, approval: { ...approved!, by: 'auto' } }), 'refuse');
  assert.equal(verdict(test1, [{ ...recorded('Add a ship'), id: 'w2', approval: approved }]), 'pass', 'a request merged into it carries its approval');
  assert.equal(verdict({ ...test1, approval: { state: 'declined', by: LOTH, at: T } as WorkItem['approval'] }, [{ ...recorded('Add a ship'), id: 'w2', approval: approved }]), 'refuse', 'its own refusal stands');
  // From before go-live: no record, or one made in warn, is never stopped.
  assert.equal(verdict(work('Add a ship')), 'would');
  assert.equal(verdict(recorded('Add a ship', {}, {}, reviewOf(GAME, undefined)!)), 'would');
  assert.equal(verdict(test1, [], files, reviewOf(GAME, undefined)!), 'would', 'warn refuses nothing');
  assert.equal(mergeVerdict({ files, works: [], rule: ON, reviewer: isLoth }).what, 'pass', 'no request of the ledger is on it');
});

test("w11793: the pull request is read whole: a rename's old path counts, and so do files GitHub does not list", async () => {
  const gh = (changed: number) => async (_: string, args: string[]) => ({ code: 0, stderr: '', stdout: args[1].includes('/files') ? '["docs/a.md","Assets/Scripts/A.cs"]\n["docs/b.md",""]\n' : JSON.stringify({ head: 'abc', title: 't', body: null, changed }) });
  assert.deepEqual(await readGamePr(gh(2) as never, GAME, 7), { head: 'abc', title: 't', body: '', files: ['docs/a.md', 'Assets/Scripts/A.cs', 'docs/b.md'] });
  assert.ok((await readGamePr(gh(3) as never, GAME, 7)).files.includes(UNLISTED));
  await assert.rejects(readGamePr((async () => ({ code: 1, stdout: '', stderr: 'HTTP 502' })) as never, GAME, 7), /502/);
});

test("w11793: a worker's own merge asks the portal: held, unreachable and unknown", async () => {
  const env = { [TOKEN_ENV]: 't' };
  assert.equal(asksGameReview(GAME, env), true);
  assert.equal(asksGameReview('Final-Factory/ffu', env), false);
  assert.equal(asksGameReview(GAME, {}), false, "a person's own shell");
  const ask = (answer: () => Promise<unknown>) => gameReviewRefusal(GAME, 7, env, answer as never);
  assert.equal(await ask(async () => ({ hold: false, why: 'ok' })), undefined);
  assert.match((await ask(async () => ({ hold: true, wait: true, why: 'w1 has no approval' })))!, /held by the game review .*w1 has no approval.*waiting on a reviewer/);
  assert.match((await ask(async () => { throw new Error('timed out'); }))!, /could not say.*Try again/);
  assert.equal(await gameReviewRefusal('Final-Factory/ffu', 7, env, (async () => { throw new Error('not asked'); }) as never), undefined);
  assert.match(gameGate('r#1', new Error('pr_clash is not available here')).note!, /not checked/);
});
