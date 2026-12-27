// w11716: a scheduled workflow that stays red on a trunk files one request, through the real ledger and a fake GitHub that
// answers in REST's own shapes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failuresIn, ScheduledRunsWatch, testsCounted, watchedRepos } from './scheduledRuns.ts';
import { workflowOf, type ActionsRun } from './repoCi.ts';
import { setup } from './orchestratorsTestKit.ts';
import type { Config } from './config.ts';
import type { WorkItem } from '../shared/types.ts';

const REPO = 'Final-Factory/ff-factory';
const T = '2026-12-27T09:20:03.3000992Z ';
const log = (...lines: string[]) => lines.map((l) => T + l).join('\n');
const PASSED = log('ℹ tests 812', 'ℹ fail 0');
const FAILED = log('ℹ tests 812', 'ℹ fail 1', '✖ failing tests:', '', 'test at server\\review.test.ts:110:1', '✖ publish_review: the caps hold (10.6945ms)', '  AssertionError: no', '##[error]Process completed with exit code 1.');
const NEVER_RAN = log('6 test files', 'D:\\a\\_temp\\c971.sh: line 16: /c/node: Argument list too long', '##[error]Process completed with exit code 126.');

/** A repo's scheduled runs, one a day from 2026-12-01, and the watch looking at them. */
function world(t: Parameters<typeof setup>[0], file = 'windows.yml') {
  const { store, o, cfg } = setup(t);
  const runs: ActionsRun[] = [];
  const logs: Record<number, string | number> = {};
  const reads: string[] = [];
  let now = Date.parse('2026-12-01T09:17:00Z');
  let state = 'active';
  (o as unknown as { now: () => Date }).now = () => new Date(now);
  const gh = async (_cmd: string, args: string[]) => {
    const url = args.find((a) => a.startsWith('repos/'))!;
    reads.push(url);
    const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
    let m: RegExpExecArray | null;
    if ((m = /\/jobs\/(\d+)\/logs$/.exec(url))) {
      const l = logs[Number(m[1]) / 10];
      return typeof l === 'string' ? { code: 0, stdout: l, stderr: '' } : { code: 1, stdout: '', stderr: `gh: HTTP ${l ?? 404}` };
    }
    if ((m = /\/runs\/(\d+)\/jobs/.exec(url))) {
      const r = runs.find((x) => x.id === Number(m![1]))!;
      return ok({ jobs: [{ id: r.id * 10, name: 'Windows tests (1/6)', conclusion: r.conclusion, steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'The tests that need Windows', conclusion: r.conclusion }] }] });
    }
    if (/\/actions\/workflows\/[^/]+$/.test(url)) return ok({ state });
    assert.match(url, /event=schedule&branch=main&status=completed/);
    const of = /\/workflows\/([^/]+)\/runs/.exec(url)?.[1];
    return ok({ workflow_runs: runs.filter((r) => !of || workflowOf(r) === of).toReversed() });
  };
  const make = () => new ScheduledRunsWatch({ cfg, orchestrators: o, gh: () => gh, repos: [{ repo: REPO, trunk: 'main' }], now: () => now });
  let w = make();
  return {
    store, reads, logs,
    /** The next day's run, then a look. */
    day: async (conclusion: string, l: string | number = conclusion === 'success' ? PASSED : FAILED) => {
      now += 24 * 3600_000;
      const id = 100 + runs.length;
      runs.push({ id, path: `.github/workflows/${file}`, event: 'schedule', status: 'completed', conclusion, created_at: new Date(now).toISOString() });
      logs[id] = l;
      now += 3600_000;
      return w.tick();
    },
    look: () => w.tick(),
    fresh: () => (w = make()),
    disable: () => (state = 'disabled_manually'),
    filed: () => [...store.work.values()].filter((x) => x.keys.some((k) => k.startsWith('scheduled-red:'))),
    close: (id: string, over: Partial<WorkItem> = { status: 'done' }) => store.putWork({ ...store.work.get(id)!, ...over, updatedAt: new Date(now).toISOString() }),
    put: (over: Partial<WorkItem>) => {
      const by = { userId: 'lothsahn', displayName: 'lothsahn' } as WorkItem['requestedBy'];
      const x = { id: 'w900', title: 'x', brief: 'y', priority: 'normal', keys: [], requestedBy: by, requesters: [by], humanAsked: true, status: 'new', createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), sessionIds: [], overlaps: [], asks: 0, log: [], repo: REPO, ...over } as WorkItem;
      store.putWork(x);
      return x.id;
    },
  };
}

test('red twice in a row files one request that names the workflow, both runs, and what failed', async (t) => {
  const w = world(t);
  await w.day('success');
  await w.day('failure');
  assert.equal(w.filed().length, 0, 'one red run files nothing');
  await w.day('failure');
  const [r, ...others] = w.filed();
  assert.equal(others.length, 0);
  assert.equal(r.repo, REPO);
  assert.equal(r.ledger, 'portal');
  assert.equal(r.priority, 'high');
  assert.equal(r.approval?.state, 'approved');
  assert.match(r.title, /ff-factory main: scheduled windows\.yml is red, 2 runs in a row/);
  assert.match(r.brief, /first red run: 2026-12-03 10:17 UTC, https:\/\/github\.com\/Final-Factory\/ff-factory\/actions\/runs\/101\n/);
  assert.match(r.brief, /newest red run: .*\/runs\/102\n/);
  assert.match(r.brief, /last green run: .*\/runs\/100\n/);
  assert.match(r.brief, /job: Windows tests \(1\/6\); failed step: The tests that need Windows/);
  assert.match(r.brief, /failing tests \(1\):\npublish_review: the caps hold\n/);
});

test('still red files no second one, across a restart too', async (t) => {
  const w = world(t);
  for (let i = 0; i < 4; i++) await w.day('failure');
  assert.equal(w.filed().length, 1);
  assert.match(w.filed()[0].brief, /at least since/);
  w.fresh(); // its state is read from the file, or, not written yet, the open request is found by the runs it names
  await w.day('failure');
  await w.look();
  assert.equal(w.filed().length, 1);
});

test('green again is noted on the request, told, and forgotten: two more red ones file anew', async (t) => {
  const w = world(t);
  await w.day('failure');
  await w.day('failure');
  const [r] = w.filed();
  assert.deepEqual(await w.day('success'), [`${REPO}/windows.yml is green again (${r.id})`]);
  assert.ok(w.store.work.get(r.id)!.log.some((l) => /green again: .*runs\/102/.test(l)));
  assert.equal(w.store.work.get(r.id)!.status, 'new', 'a green run closes nothing');
  assert.deepEqual(await w.look(), [], 'told once');
  w.close(r.id);
  await w.day('failure');
  assert.equal(w.filed().length, 1);
  await w.day('failure');
  assert.equal(w.filed().length, 2);
});

test('red once files nothing, and a cancelled run counts neither way', async (t) => {
  const w = world(t);
  await w.day('success');
  await w.day('failure');
  await w.day('success');
  await w.day('failure');
  await w.day('cancelled');
  await w.day('skipped');
  assert.equal(w.filed().length, 0);
  await w.day('timed_out');
  assert.equal(w.filed().length, 1, 'red, cancelled, skipped, red is two in a row');
  await w.day('cancelled');
  assert.ok(!w.filed()[0].log.some((l) => /green again/.test(l)));
});

test('a run that ran no tests: a red one says so, and a green one is red', async (t) => {
  const w = world(t);
  await w.day('success');
  await w.day('failure', NEVER_RAN);
  await w.day('success', log('0 test files'));
  const [r] = w.filed();
  assert.match(r.title, /windows\.yml is red, 2 runs in a row \(the newest ran no tests\)/);
  assert.match(r.brief, /counted no test at all/);
  await w.day('failure', NEVER_RAN);
  assert.equal(w.filed().length, 1);
  assert.equal((await w.day('success')).length, 1, 'a green run with tests clears it');

  const red = world(t);
  await red.day('failure', NEVER_RAN);
  await red.day('failure', NEVER_RAN);
  assert.match(red.filed()[0].brief, /Argument list too long/);
});

test('a green run whose logs are gone is green; one whose logs cannot be read now is asked again', async (t) => {
  const w = world(t);
  await w.day('failure');
  await w.day('success', 410);
  await w.day('failure');
  assert.equal(w.filed().length, 0);
  await w.day('success', 502);
  await w.day('failure');
  assert.equal(w.filed().length, 0);
  w.logs[103] = log('no summary');
  await w.look();
  assert.equal(w.filed().length, 1);
});

test('other workflows are judged by their conclusion alone', async (t) => {
  const w = world(t, 'vm-scripts.yml');
  await w.day('success', 'no tests here');
  await w.day('failure');
  assert.equal(w.filed().length, 0);
  assert.ok(!w.reads.some((u) => u.endsWith('/logs')));
});

test('a request that names one of the red runs is the request: noted on it, nothing filed', async (t) => {
  const w = world(t);
  await w.day('failure');
  const id = w.put({ brief: 'windows.yml is red: https://github.com/Final-Factory/ff-factory/actions/runs/100' });
  await w.day('failure');
  await w.day('failure');
  assert.equal(w.filed().length, 0);
  assert.equal(w.store.work.get(id)!.log.filter((l) => /red 2 runs in a row/.test(l)).length, 1);
});

test('done while red: only two red runs started after it file another; declined stays quiet until green', async (t) => {
  const w = world(t);
  await w.day('failure');
  await w.day('failure');
  const [r] = w.filed();
  w.close(r.id);
  await w.look();
  await w.day('failure');
  assert.equal(w.filed().length, 1);
  await w.day('failure');
  assert.equal(w.filed().length, 2);
  const again = w.filed()[1];
  assert.match(again.brief, new RegExp(`${r.id} was filed for this before`));
  w.close(again.id, { status: 'cancelled' });
  for (let i = 0; i < 3; i++) await w.day('failure');
  assert.equal(w.filed().length, 2);
});

test('a fix already done when the watch first looks is not filed again for the old runs', async (t) => {
  const w = world(t);
  await w.day('failure');
  const id = w.put({ brief: 'run 100 is red' });
  w.close(id);
  await w.day('failure');
  assert.equal(w.filed().length, 0, 'one red run since it was done');
  await w.day('failure');
  assert.equal(w.filed().length, 1);
});

test('a workflow that was disabled is not raised', async (t) => {
  const w = world(t);
  w.disable();
  await w.day('failure');
  await w.day('failure');
  assert.equal(w.filed().length, 0);
});

test('what a log says failed, and how many tests it counts', () => {
  assert.deepEqual(failuresIn(FAILED), { tests: ['publish_review: the caps hold'], lines: [] });
  assert.match(failuresIn(NEVER_RAN).lines.join('\n'), /Argument list too long/);
  assert.equal(testsCounted(`${PASSED}\n${PASSED}`), 1624);
  assert.equal(testsCounted(NEVER_RAN), 0);
});

test('each repo is watched by one portal', () => {
  const of = (c: Partial<Config>) => watchedRepos(c).map((x) => x.repo.split('/')[1]).sort();
  assert.deepEqual(of({}), ['FinalFactory', 'ff-factory', 'ffu']);
  assert.deepEqual(of({ hub: { finalFactoryCell: true } } as Partial<Config>), ['ff-factory']);
  assert.deepEqual(of({ cellMode: { project: 'final-factory' } } as Partial<Config>), ['FinalFactory', 'ffu']);
  assert.deepEqual(of({ cellMode: { project: 'other' } } as Partial<Config>), []);
});
