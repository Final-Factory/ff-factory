// w11877: a request's durable small mark (WorkItem.smallMark): every start path reads it, so a timed leg starts on its
// person's Small tasks list whoever starts it (w100528 and w100534 started on Opus).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SessionInfo, WorkItem } from '../shared/types.ts';
import { Store } from './store.ts';
import { LOTH, putRequests, setupOnMachine, startedFor, timedLegRow, twoComputers, until } from './orchestratorsTestKit.ts';
import { legsToMark, markedLegsLine, requestSmallReason, timedLegMark, timedLegNeedsDefault, withSmallMark } from './smallMark.ts';
import { workerModelChoice } from './workerModel.ts';

const LISTS = { lothsahn: { worker: { primary: ['opus'], fallback: [] }, small: { primary: ['sonnet'], fallback: [] } } };
const MARK = { small: true, why: 'fixed-script timed leg', by: 'FF Factory (timed_place)', at: '2026-12-31T00:00:00.000Z' };
const SMALL_LINE = /on sonnet \(small list: sonnet; small: fixed-script timed leg; Lothsahn's Small tasks list\)/;
const DEFAULT_LINE = /on opus \(default list: opus; Lothsahn's default model\)/;

type Env = Awaited<ReturnType<typeof setupOnMachine>>;
function lay(env: Env, leg: Partial<WorkItem>) {
  env.store.putSettings({ modelLists: structuredClone(LISTS) });
  putRequests(env.store, [{ id: 'w1', status: 'active', requestedBy: LOTH }, { ...timedLegRow('w2'), requestedBy: LOTH, ...leg }]);
}
async function rig(t: Parameters<typeof setupOnMachine>[0], leg: Partial<WorkItem> = { smallMark: MARK }, opts: Parameters<typeof setupOnMachine>[1] = {}) {
  const env = await setupOnMachine(t, opts, { sandboxes: ['alpha', 'beta'] });
  lay(env, leg);
  return env;
}
const w2 = (e: Env) => e.store.work.get('w2')!;
const last = (e: Env): SessionInfo => e.store.sessions.get(w2(e).sessionIds.at(-1)!)!;
const log = (e: Env) => w2(e).log!.join('\n');
const start = (e: Env, more: Record<string, unknown> = {}) => e.call(e.dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Time it.', title: 'w2: timed leg', work_id: 'w2', ...more });

test('dispatcher start: a marked request takes the small list with no reason given; an unmarked or cleared one the default list', async (t) => {
  await Promise.all(
    ([[{ smallMark: MARK }, 'sonnet', SMALL_LINE], [{}, 'opus', DEFAULT_LINE], [{ smallMark: { ...MARK, small: false } }, 'opus', DEFAULT_LINE]] as const).map(async ([leg, model, line]) => {
      const e = await rig(t, leg);
      const r = await start(e);
      assert.equal(r.isError, false, r.text);
      assert.equal(last(e).model, model);
      assert.equal(last(e).modelList, model === 'sonnet' ? 'small' : undefined);
      assert.match(log(e), line);
      assert.match(r.text, line);
    }),
  );
});

test('a model a person named wins over the mark; the dispatcher\'s own pick does not', async (t) => {
  const asked = await rig(t);
  const r = await start(asked, { model: 'opus', model_reason: 'asked: "Opus for this leg"' });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual([last(asked).model, last(asked).modelPinned, last(asked).modelList], ['opus', 'asked', undefined]);

  const own = await rig(t);
  const o = await start(own, { model: 'opus', model_reason: "lothsahn's default model" });
  assert.equal(o.isError, false, o.text);
  assert.equal(last(own).model, 'sonnet');
});

test('FF Factory\'s own timed-leg start (w2055) takes the small list and says so', async (t) => {
  const e = await rig(t);
  assert.equal(e.agents.startTimedLeg(w2(e), 'pc', 'pc is idle'), true);
  await until('started', () => w2(e).sessionIds.length > 0);
  assert.deepEqual([last(e).model, last(e).modelList], ['sonnet', 'small']);
  assert.match(log(e), SMALL_LINE);
  assert.match(log(e), /by FF Factory \(w2055\): pc is idle/);
});

test('automatic dispatch takes the small list', async (t) => {
  const e = await rig(t, { smallMark: MARK }, { autoDispatch: 'live' });
  assert.equal(await e.agents.assessAndRunAutoDispatch(w2(e), 'capacity_freed'), 'handled');
  assert.deepEqual([last(e).model, last(e).modelList], ['sonnet', 'small']);
  assert.match(log(e), SMALL_LINE);
});

test('pair legs all take the small list', async (t) => {
  const e = await twoComputers(t);
  lay(e, { timedLeg: undefined, queuedFor: undefined, title: 'Sync run', pair: { legs: 2 } as WorkItem['pair'], smallMark: { ...MARK, why: 'fixed script' } });
  const r = await start(e, { pair_sandboxes: ['beast/slot1'] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(w2(e).sessionIds.map((id) => e.store.sessions.get(id)!.model), ['sonnet', 'sonnet']);
  assert.match(log(e), /on sonnet \(small list: sonnet; small: fixed script; .*as leg 2 of its pair run/);
});

test('a "small:" start marks its request, so a replacement after a stop, in the same sandbox or another, stays small', async (t) => {
  const e = await rig(t, { timedLeg: undefined, queuedFor: undefined, title: 'Check the log' });
  const first = await start(e, { model_reason: 'small: read-only log check' });
  assert.equal(first.isError, false, first.text);
  assert.equal(w2(e).smallMark?.why, 'read-only log check');
  const a = last(e).id;
  await until('first turn done', () => e.store.sessions.get(a)!.status === 'idle');
  const fresh = await e.call(e.dispatcher().info, 'message_agent', { session_id: a, text: 'Start again on w2.', work_id: 'w2', title: 'Check the log', session: 'new', session_reason: 'its session stopped on a usage limit' });
  assert.equal(fresh.isError, false, fresh.text);
  const b = last(e).id;
  assert.notEqual(b, a);
  assert.deepEqual([last(e).model, last(e).modelList], ['sonnet', 'small']);
  assert.match(log(e), /new session .* on sonnet \(small list: sonnet; small: read-only log check;/);
  for (const id of [a, b]) e.sessions.sessions.get(id)?.stop(true);
  await until('stopped', () => e.store.sessions.get(b)!.status === 'stopped');
  const third = await start(e, { sandbox: 'pc/beta', another_worker: 'its sandbox is gone' });
  assert.equal(third.isError, false, third.text);
  assert.deepEqual([last(e).model, last(e).modelList], ['sonnet', 'small']);
});

type Moves = { startMoved(info: SessionInfo, w: WorkItem, to: string, why: string, hold: string, branch: undefined, lead: undefined, hb: object): Promise<string> };
test('a move for room keeps the small list, and follows a mark changed since', async (t) => {
  const move = async (e: Env) => {
    const from = last(e);
    await until('first turn done', () => e.store.sessions.get(from.id)!.status === 'idle');
    e.sessions.sessions.get(from.id)?.stop(true);
    await (e.agents as unknown as Moves).startMoved(from, w2(e), 'pc', 'room', 'pc is full', undefined, undefined, { machine: 'pc', sandbox: 'alpha', why: 'room', note: '', how: 'moved', to: 'pc' });
    assert.notEqual(last(e).id, from.id);
  };
  const plain = { timedLeg: undefined, queuedFor: undefined };
  const e = await rig(t, { ...plain, smallMark: MARK });
  assert.equal((await start(e)).isError, false);
  await move(e);
  assert.deepEqual([last(e).model, last(e).modelList], ['sonnet', 'small']);
  assert.match(log(e), /on sonnet \(small list: sonnet; kept from worker /);

  const cleared = await rig(t, { ...plain, smallMark: MARK });
  assert.equal((await start(cleared)).isError, false);
  cleared.agents.orchestrators.setSmallMark(w2(cleared), false, 'dispatcher', 'it needs diagnosis');
  await move(cleared);
  assert.deepEqual([last(cleared).model, last(cleared).modelList], ['opus', undefined]);
});

test('small list on Gemini with Gemini held: Sonnet starts', async (t) => {
  const e = await rig(t);
  e.store.putSettings({ modelLists: { lothsahn: { worker: LISTS.lothsahn.worker, small: { primary: ['gemini-4-neon'], fallback: ['sonnet'] } } } });
  (e.agents as unknown as { gemini(): object }).gemini = () => ({ out: 'held until 18:00' });
  const r = await start(e);
  assert.equal(r.isError, false, r.text);
  assert.deepEqual([last(e).model, last(e).modelList], ['sonnet', 'small']);
  assert.match(log(e), SMALL_LINE);
});

test('decide_work small sets and clears it on a queued request, with the note as its why', async (t) => {
  const e = await rig(t, {});
  const set = await e.call(e.dispatcher().info, 'decide_work', { id: 'w2', small: true, note: 'fixed script' });
  assert.equal(set.isError, false, set.text);
  assert.deepEqual([w2(e).smallMark?.small, w2(e).smallMark?.why, w2(e).status], [true, 'fixed script', 'queued']);
  const clear = await e.call(e.dispatcher().info, 'decide_work', { id: 'w2', small: false, note: 'it judges stills' });
  assert.equal(clear.isError, false, clear.text);
  assert.equal(w2(e).smallMark?.small, false);
  assert.deepEqual(e.agents.orchestrators.markQueuedLegs(), { small: [], notSmall: [], judgedAgain: [] }, 'the backfill never marks a cleared one again');
  assert.equal((await start(e)).isError, false);
  assert.equal(last(e).model, 'opus');
});

test('request_work and update_work take the why, and "none" clears it', async (t) => {
  const e = await rig(t);
  const h = e.chat(LOTH);
  h.lastFrom = 'human';
  const chat = h.info;
  const filed = await e.call(chat, 'request_work', { title: 'Read the nightly log', brief: 'Say what failed.', small: 'read-only check' });
  assert.equal(filed.isError, false, filed.text);
  const w = [...e.store.work.values()].find((x) => x.title === 'Read the nightly log')!;
  assert.deepEqual([w.smallMark?.small, w.smallMark?.why, w.smallMark?.by], [true, 'read-only check', 'Lothsahn']);
  const none = await e.call(chat, 'update_work', { id: w.id, small: 'none' });
  assert.equal(none.isError, false, none.text);
  assert.equal(e.store.work.get(w.id)!.smallMark?.small, false);
});

test('timed_place marks the leg it files, and not one whose brief needs the default model', async (t) => {
  const e = await rig(t);
  await startedFor(e, 'w1');
  const sid = e.store.work.get('w1')!.sessionIds.at(-1)!;
  const file = (what: string, brief: string) => e.store.work.get(e.agents.orchestrators.fileTimedLeg(sid, { what, brief, from: 'pc', needs: ['biscuit'], why: 'pc is big' }).id)!;
  assert.equal(file('belt A/B', 'Build abc123 and def456, run the fixed bench script on both, report p50 and p99.').smallMark?.small, true);
  const hard = file('stall', 'Time both sides, then find the root cause of the stall.');
  assert.deepEqual([hard.smallMark?.small, hard.smallMark?.why], [false, 'its brief asks for open-ended diagnosis']);
});

test('the mark lasts through a restart, and the start-up backfill marks only queued legs without a worker', async (t) => {
  const e = await rig(t, {});
  putRequests(e.store, [{ ...timedLegRow('w3'), requestedBy: LOTH, brief: 'Time it, then judge the picture quality of both stills.' }, { ...timedLegRow('w4'), requestedBy: LOTH, status: 'active', sessionIds: ['aaaaaaaa'] }, { id: 'w5', requestedBy: LOTH, status: 'queued' }]);
  assert.deepEqual(e.agents.orchestrators.markQueuedLegs(), { small: ['w2'], notSmall: ['w3'], judgedAgain: [] });
  assert.deepEqual(['w2', 'w3', 'w4', 'w5'].map((id) => e.store.work.get(id)!.smallMark?.small), [true, false, undefined, undefined]);
  e.store.flush();
  const again = new Store(e.dir);
  assert.deepEqual(again.work.get('w2')!.smallMark, w2(e).smallMark);
  assert.deepEqual(legsToMark(again.work.values()), []);
});

test('the rules on their own', () => {
  assert.equal(timedLegNeedsDefault('Run the fixed script. Do not investigate regressions; no code changes, no diagnosis.'), undefined);
  assert.equal(timedLegNeedsDefault('Compare the frame times of both sides on save X.'), undefined);
  assert.equal(timedLegNeedsDefault('If it is slower, fix the code and time again.'), 'code changes');
  assert.equal(timedLegNeedsDefault('Judge the picture of both builds.'), 'picture-quality judgement');
  assert.equal(timedLegMark({ title: 'bench', brief: 'x' }, 'x', 'now').why, 'fixed-script timed leg');
  assert.equal(requestSmallReason({ title: 'Small: fix a word', brief: 'x', smallMark: { ...MARK, small: false } }), undefined);
  const cfg = { models: ['opus', 'sonnet', 'fable'], defaultModel: 'auto' };
  const w = { title: 'a', brief: 'b', smallMark: MARK };
  // A person's dashboard start: the form's preselected default is no choice; another model is.
  assert.equal(withSmallMark(cfg, { model: 'opus' }, w, 'human').model, undefined);
  assert.equal(withSmallMark(cfg, { model: 'fable' }, w, 'human').model, 'fable');
  assert.equal(workerModelChoice(cfg, withSmallMark(cfg, {}, w, 'orchestrator'), 'orchestrator').model, 'sonnet');
});

const FIXED = 'Sides: A = 1a2b3c4d5, B = 9f8e7d6c5. Run scripts/bench/belts.py on save X, 5 runs a side, 1920x1080. PASS: p99 of B at most 2% over A.';
test('a leg that only mentions earlier diagnosis, code changes or picture work is small', () => {
  for (const s of [
    'Belt pass iteration 2 after w100537 diagnosis.',
    'This times the fix from the root cause found in w100537.',
    'For the investigation in w100537, we need the numbers of both sides.',
    'Report p50 and p99 for the investigation in w100537.',
    'Report the numbers after the w100537 diagnosis, and a table.',
    'The bug hunt in w100537 is finished; its bisect named 9f8e7d6c5.',
    'Background: investigate the stall, w100537, closed.',
    'Times the optimization in PR #812.',
    'PR #812: optimize the belt shader. Time it against main.',
    'B holds the change "Refactor the cull system" (w100537).',
    'w100541: rewrite of the splitter system, merged.',
    'B is the branch optimize-belts, which workers used to fix the shader bug.',
    'w100537 had to fix the code of the culling pass first.',
    'The picture quality was judged in w100537 and is not part of this leg.',
    'Compare p99 at picture quality High on both sides.',
    'Stills were compared after w100537; compare only the frame times here.',
    'Do not change any code, investigate or diagnose: if B fails, report the numbers.',
    'Report what you measured and do not\ninvestigate.',
    'If a run fails, do not fix the code.',
    'Title of the parent request: Fix the shader bug.',
    'Previous iteration: diagnose the stall (done).',
    'If B misses, hand the numbers back; w100537 investigates.',
    'This leg serves w100540 (implement the batch path).',
    'Commits: 1a2b3c4d5 (fix the shader bug), 9f8e7d6c5 (main).',
  ]) assert.equal(timedLegNeedsDefault(`${s}\n${FIXED}`, 'belts iteration 2 after w100537 diagnosis'), undefined, s);
  // In doubt, set commits and a listed script make it small: only its title, a quote or a purpose words the ask.
  assert.equal(timedLegNeedsDefault(FIXED, 'Optimize the belt shader'), undefined);
  assert.equal(timedLegNeedsDefault(`Time both to find the root cause of the stall. ${FIXED}`), undefined);
  assert.equal(timedLegNeedsDefault('See how it goes.', 'Optimize the belt shader'), 'code changes');
  assert.equal(timedLegNeedsDefault('Time both to find the root cause of the stall.'), 'open-ended diagnosis');
});

test('a leg that asks for diagnosis, code changes or picture judgement stays not small, set commits or not', () => {
  const asks: [string, string[]][] = [
    ['open-ended diagnosis', ['Diagnose any stall over 50 ms.', 'Then find the root cause of the stall.', 'If B is slower, investigate.', 'Build both, run the script and diagnose any regression.', 'After the w100537 diagnosis, work out why B still stalls.', '- bisect the regression between A and B', 'You must explain why B is slower.', 'Report the numbers and a root-cause analysis.', 'Goal: find what causes the hitch.', 'Why is B slower?', 'A short diagnosis is needed.', 'Run the script, then hunt down the spike.']],
    ['code changes', ['Fix the shader if it is slower.', 'Then optimize the worst system and time again.', 'If it is slower, fix the code and time again.', 'Time both, refactor the slow path, and time again.', '2. Implement the batch path.', 'Please rewrite the cull loop.']],
    ['picture-quality judgement', ['Judge the picture of both builds.', 'Take stills and compare the two images.', 'Time both, then rate the stills.', 'Say which side looks better.', 'Look at both stills and say which looks better.', 'Assess the picture quality.']],
  ];
  for (const [what, all] of asks) for (const s of all) {
    assert.equal(timedLegNeedsDefault(`${FIXED}\n${s}`), what, s);
    assert.equal(timedLegNeedsDefault(s), what, s);
  }
});

test('at start, legs the automatic rule held not small are judged again; a mark a person or dispatcher set is not', async (t) => {
  const held = (by: string, why = 'its brief asks for open-ended diagnosis') => ({ small: false, why, by, at: '2027-01-01T04:30:30.000Z' });
  const brief = `Iteration 2 after w100537 diagnosis. ${FIXED}`;
  const e = await rig(t, { brief, smallMark: held('FF Factory') });
  const leg = (id: string, more: Partial<WorkItem>) => ({ ...timedLegRow(id), requestedBy: LOTH, brief, ...more });
  putRequests(e.store, [
    leg('w3', { smallMark: held('FF Factory (timed_place)') }),
    leg('w4', { smallMark: held('dispatcher') }),
    leg('w5', { smallMark: held('Lothsahn', 'it needs judgement') }),
    leg('w6', { smallMark: held('FF Factory'), brief: `${FIXED} Then diagnose the stall.` }),
    leg('w7', { smallMark: held('FF Factory'), status: 'active' }),
  ]);
  const m = e.agents.orchestrators.markQueuedLegs();
  assert.deepEqual(m, { small: [], notSmall: [], judgedAgain: ['w2', 'w3'] });
  assert.deepEqual(['w2', 'w3', 'w4', 'w5', 'w6', 'w7'].map((id) => e.store.work.get(id)!.smallMark!.small), [true, true, false, false, false, false]);
  assert.deepEqual(e.agents.orchestrators.markQueuedLegs().judgedAgain, []);
  assert.equal((await start(e)).isError, false);
  assert.equal(last(e).model, 'sonnet');
  assert.equal(markedLegsLine({ small: ['w1', 'w2'], notSmall: ['w3'], judgedAgain: ['w4'] }), 'small mark (w11877): queued timed legs marked: 2 small (w1, w2), 1 not small (w3); judged again from not small to small: 1 leg(s) (w4)');
  assert.equal(markedLegsLine({ small: [], notSmall: [], judgedAgain: [] }), undefined);
});
