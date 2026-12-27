// w11634: Final Factory's portal showed CI runner states copied from the main portal the evening it moved, as if they were
// current. A project's portal shows what the main daemon says of its runners, or says how old its reading is, and sends
// that computer no plan and no hold for them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CI_READING_OLD_MS, ciReadingOldMs, ciRunnersReportOf, type CiRunnersReport } from '../shared/ciRunnerCounts.ts';
import type { CiRunnersGithub } from './ciRunners.ts';
import type { ToDaemon } from './machineProtocol.ts';
import { twoComputers } from './orchestratorsTestKit.ts';

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const COUNTS = { ffu: { count: 1, why: 'the old count', by: 'a person', at: '2026-12-25T20:00:00Z' } };
const report = (at: string, extra: Partial<CiRunnersReport> = {}): CiRunnersReport => ({
  at,
  runners: [
    { name: 'ffu-1', root: '/r/1', state: 'busy', plan: 'on' },
    { name: 'ffu-2', root: '/r/2', state: 'suspended', by: 'hold', plan: 'off' },
  ],
  ...extra,
});

/** Two linked computers, with what this portal sends their daemons; `cell`: the portal is a project's. */
async function portal(t: Parameters<typeof twoComputers>[0], cell: boolean) {
  const env = await twoComputers(t);
  const mm = env.machines as unknown as { cfg: { cellMode?: unknown }; post(id: string, m: ToDaemon, wait?: boolean): unknown };
  if (cell) mm.cfg.cellMode = { project: 'game' };
  t.after(() => void delete mm.cfg.cellMode);
  const posts: ToDaemon['type'][] = [];
  const post = mm.post.bind(env.machines);
  mm.post = (id, m, wait) => (posts.push(m.type), post(id, m, wait));
  env.machines.ciGithub = { get: () => ({ status: 'online', busy: false, labels: ['ffu'] }), readAt: () => Date.now() } as unknown as CiRunnersGithub;
  const read = async () => (await env.call(env.dispatcher().info, 'ci_runners', { machine: 'pc' })).text;
  const ciBusy = () => env.agents.places().find((p) => p.id === 'pc')?.ciBusy;
  return { env, posts, read, ciBusy };
}

test('w11634: a copied reading is marked old with its age and date, and places no work', async (t) => {
  const { env, read, ciBusy } = await portal(t, true);
  env.machines.update('pc', { ciRunners: report(ago(5 * 60 * MIN + 7 * MIN)), ciRunnerCounts: COUNTS });
  const text = await read();
  assert.match(text, /OLD READING, 5 h 7 min old: not the state now\. The main portal's ci_runners shows that\./);
  assert.match(text, /runners \(daemon \d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ/);
  assert.doesNotMatch(text, /the old count/, "the copied counts are not this computer's");
  assert.equal(ciBusy(), undefined);
});

test("w11634: a report passed on by the project's daemon shows the main daemon's plan and hold, whatever this portal's own say", async (t) => {
  const { env, posts, read, ciBusy } = await portal(t, true);
  env.machines.runnerHoldFor = () => "the project's hold";
  env.machines.update('pc', { ciRunners: report(ago(MIN), { via: 'main', planWhy: 'ffu 3 of 4 (3, set)' }), ciRunnerCounts: COUNTS, runnerHold: { why: 'the main hold', since: ago(MIN), stopped: ['ffu-2'], busy: [], startOnLift: [] } });
  const text = await read();
  assert.doesNotMatch(text, /OLD READING|the project's hold|the old count/);
  assert.match(text, /Its plan: ffu 3 of 4 \(3, set\)/);
  assert.match(text, /ffu-2 \(ffu\): suspended \(stopped by the hold: the main hold\), plan off/);
  assert.equal(ciBusy(), 1);

  env.machines.syncCiRunnerPlans('pc', Date.now(), true);
  env.machines.syncRunnerHolds('pc');
  assert.equal(env.machines.ciRunnerPlanOf('pc'), undefined);
  assert.deepEqual(posts.filter((p) => p !== 'agents_hold'), []);

  env.machines.update('pc', { runnerHold: undefined });
  const list = await env.call(env.dispatcher().info, 'list_machines', {});
  assert.match(list.text, /CI runners \(w5916\): runners: go on \(a hold in this portal stops no CI runner/);
});

test("w11634: a project's portal refuses to set a count and changes nothing; the main one still sets it and sends its plan and hold", async (t) => {
  const cell = await portal(t, true);
  const set = { machine: 'pc', kind: 'ffu', count: 1, why: 'test' };
  const no = await cell.env.call(cell.env.dispatcher().info, 'ci_runners', set);
  assert.equal(no.isError, true);
  assert.match(no.text, /not this portal's to scale: .*main portal.*Nothing was changed/);
  assert.equal(cell.env.store.machines.get('pc')!.ciRunnerCounts, undefined);

  const main = await portal(t, false);
  main.env.machines.update('pc', { ciRunners: report(ago(5 * 60 * MIN)) });
  const text = await main.read();
  assert.doesNotMatch(text, /OLD READING/, 'its own linked daemon reports every change');
  assert.equal(main.ciBusy(), 1);
  const ok = await main.env.call(main.env.dispatcher().info, 'ci_runners', set);
  assert.ok(!ok.isError, ok.text);
  main.env.machines.runnerHoldFor = () => 'held';
  main.env.machines.syncRunnerHolds('pc');
  assert.ok(main.posts.includes('ci_runner_plan') && main.posts.includes('runner_hold'), main.posts.join(' '));
});

test('w11634: the age of a reading, and what is kept of a report', () => {
  const now = Date.parse('2026-12-27T03:00:00Z');
  const at = (ms: number) => report(new Date(now - ms).toISOString());
  assert.equal(ciReadingOldMs(at(CI_READING_OLD_MS), now, false), undefined);
  assert.equal(ciReadingOldMs(at(CI_READING_OLD_MS + 1), now, false), CI_READING_OLD_MS + 1);
  assert.equal(ciReadingOldMs(at(CI_READING_OLD_MS + 1), now, true), undefined);
  assert.equal(ciReadingOldMs(report('no time'), now, false), Infinity);
  const kept = ciRunnersReportOf({ ...at(0), via: 'main', planWhy: 'w' });
  assert.deepEqual([kept?.via, kept?.planWhy], ['main', 'w']);
  assert.equal(ciRunnersReportOf({ ...at(0), via: 'other' })?.via, undefined);
});
