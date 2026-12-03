import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitsOnlyAway, awayLabels, awayLabelsOf, isAwayLeg, mergeRunners, nextRunnerPage, offlineByMachine, offlineLabels, RUNNER_PAGES } from '../machine/awayRunners.ts';
import { settleAwayRuns, type WorkflowRun } from '../machine/prFlow.ts';
import { checksState, ghChecks } from './blockerWatch.ts';

// w3147: measured 2026-11-06 04:08Z on Final-Factory/ffu, both m3 runners offline and 56 ffu-macos jobs queued.
const RUNNERS_M3_OFF = { runners: [
  { name: 'ffu-biscuit', status: 'online', labels: [{ name: 'self-hosted' }, { name: 'ffu-linux' }] },
  { name: 'ffu-beast', status: 'online', labels: [{ name: 'self-hosted' }, { name: 'ffu-windows' }] },
  { name: 'ffu-m3', status: 'offline', labels: [{ name: 'self-hosted' }, { name: 'macOS' }] },
  { name: 'ffu-m3-2', status: 'offline', labels: [{ name: 'self-hosted' }, { name: 'macOS' }] },
] };
const RUNNERS_M3_ON = { runners: RUNNERS_M3_OFF.runners.map((r) => (r.name === 'ffu-m3' ? { ...r, status: 'online' } : r)) };
const JOBS_ONLY_MAC = [
  { name: 'check', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-linux'] },
  { name: 'test (ffu-windows)', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-windows'] },
  { name: 'test (macOS)', status: 'queued', conclusion: null, labels: ['self-hosted', 'macOS'] },
  { name: 'hashcheck (ffu-linux)', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-linux'] },
  { name: 'hashcheck (ffu-windows)', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-windows'] },
  { name: 'hashcheck (macOS)', status: 'queued', conclusion: null, labels: ['self-hosted', 'macOS'] },
  { name: 'release', status: 'completed', conclusion: 'skipped', labels: ['self-hosted', 'ffu-linux'] },
];

test('w3147: away labels are macOS on ffu only, and away only while every runner carrying it is offline', () => {
  assert.deepEqual(awayLabelsOf('final-factory/ffu'), ['macOS']);
  assert.deepEqual(awayLabelsOf('Final-Factory/FinalFactory'), []);
  assert.deepEqual(offlineLabels(RUNNERS_M3_OFF, ['macOS']), ['macOS']);
  assert.deepEqual(offlineLabels(RUNNERS_M3_ON, ['macOS']), []);
  assert.deepEqual(offlineLabels({ runners: [] }, ['macOS']), [], 'no runner with the label: not away');
});

test('w3147: a run waiting only on queued macOS legs counts as green; a red, a running macOS leg or a queued Linux leg does not', () => {
  assert.equal(awaitsOnlyAway(JOBS_ONLY_MAC, ['macOS']), true);
  assert.equal(awaitsOnlyAway(JOBS_ONLY_MAC, []), false);
  const red = JOBS_ONLY_MAC.map((j) => (j.name === 'test (ffu-windows)' ? { ...j, conclusion: 'failure' } : j));
  assert.equal(awaitsOnlyAway(red, ['macOS']), false);
  const macRunning = JOBS_ONLY_MAC.map((j) => (j.name === 'test (macOS)' ? { ...j, status: 'in_progress' } : j));
  assert.equal(awaitsOnlyAway(macRunning, ['macOS']), false);
  const linuxQueued = JOBS_ONLY_MAC.map((j) => (j.name === 'check' ? { ...j, status: 'queued', conclusion: null } : j));
  assert.equal(awaitsOnlyAway(linuxQueued, ['macOS']), false);
  assert.equal(awaitsOnlyAway(JOBS_ONLY_MAC.filter((j) => j.status === 'completed'), ['macOS']), false, 'a finished run is not this case');
  assert.equal(isAwayLeg({ name: 'test (macOS)', status: 'QUEUED' }, ['macOS']), true, 'a rollup check by its matrix name');
});

test('w3147: the rollup reading leaves queued macOS checks out only when the label is away', () => {
  const rollup = JOBS_ONLY_MAC.map((j) => ({ name: j.name, status: j.status.toUpperCase(), conclusion: j.conclusion?.toUpperCase() }));
  const ref = 'Final-Factory/ffu#270';
  assert.equal(checksState({ state: 'OPEN', statusCheckRollup: rollup }, ref).done, false);
  const s = checksState({ state: 'OPEN', statusCheckRollup: rollup }, ref, ['macOS']);
  assert.equal(s.green, true);
  assert.match(s.text, /all 5 checks passed or skipped; 2 macOS legs still queued/);
});

const fakeGh = (runners: object, jobs: object[]) => (cmd: string, args: string[]) => {
  const a = args.join(' ');
  if (a.includes('/actions/runners')) return { code: 0, out: JSON.stringify(runners), err: '' };
  if (a.includes('/jobs')) return { code: 0, out: JSON.stringify({ jobs }), err: '' };
  return { code: 1, out: '', err: `unexpected ${cmd} ${a}` };
};

test('w3147: ff-pr settles a run that waits only on queued macOS legs while the m3 is off, and not while it is on', () => {
  const runs = (): WorkflowRun[] => [{ databaseId: 42126190535, name: 'ci', workflowName: 'ci', status: 'in_progress' }];
  const off = runs();
  assert.equal(settleAwayRuns({ run: fakeGh(RUNNERS_M3_OFF, JOBS_ONLY_MAC) }, 'Final-Factory/ffu', off), 2);
  assert.equal(off[0].status, 'completed');
  assert.equal(off[0].conclusion, 'success');
  const on = runs();
  assert.equal(settleAwayRuns({ run: fakeGh(RUNNERS_M3_ON, JOBS_ONLY_MAC) }, 'Final-Factory/ffu', on), 0);
  assert.equal(on[0].status, 'in_progress');
  const other = runs();
  assert.equal(settleAwayRuns({ run: fakeGh(RUNNERS_M3_OFF, JOBS_ONLY_MAC) }, 'Final-Factory/FinalFactory', other), 0);
});

test('w3147: the portal CI wait reads a run waiting only on queued macOS legs as green while the m3 is off', async () => {
  const run = async (_cmd: string, args: string[]) => {
    const a = args.join(' ');
    if (a.includes('statusCheckRollup')) return { code: 1, stdout: '', stderr: 'Resource not accessible by personal access token' };
    if (a.includes('state,headRefOid')) return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'a'.repeat(40) }), stderr: '' };
    if (a.includes('/actions/runners')) return { code: 0, stdout: JSON.stringify(RUNNERS_M3_OFF), stderr: '' };
    if (a.includes('/jobs')) return { code: 0, stdout: JSON.stringify({ jobs: JOBS_ONLY_MAC }), stderr: '' };
    if (a.includes('actions/runs?head_sha')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 7, name: 'ci', status: 'in_progress', conclusion: null }] }), stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${a}` };
  };
  const s = await ghChecks('Final-Factory/ffu#270', run as never);
  assert.equal(s.green, true);
  assert.match(s.text, /all 1 workflow runs passed or skipped; 2 macOS legs/);
});

test('w3147: when the token cannot list the runners, FF Factory seeing the m3 offline stands in (and online or unknown does not)', async () => {
  assert.deepEqual(offlineByMachine(['macOS'], (id) => (id === 'm3' ? false : true)), ['macOS']);
  assert.deepEqual(offlineByMachine(['macOS'], () => true), []);
  assert.deepEqual(offlineByMachine(['macOS'], () => undefined), []);
  assert.deepEqual(offlineByMachine(['macOS']), []);
  // Measured 2026-11-06 04:45Z: the portal's token is refused the repository's runner list (Administration: read).
  const run = (m3: boolean | undefined) => async (_cmd: string, args: string[]) => {
    const a = args.join(' ');
    if (a.includes('statusCheckRollup')) return { code: 1, stdout: '', stderr: 'Resource not accessible by personal access token' };
    if (a.includes('state,headRefOid')) return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'a'.repeat(40) }), stderr: '' };
    if (a.includes('/actions/runners')) return { code: 1, stdout: '', stderr: 'gh: Resource not accessible by personal access token (HTTP 403)' };
    if (a.includes('/jobs')) return { code: 0, stdout: JSON.stringify({ jobs: JOBS_ONLY_MAC }), stderr: '' };
    if (a.includes('actions/runs?head_sha')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 7, name: 'ci', status: 'in_progress', conclusion: null }] }), stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${a}` };
  };
  const off = await ghChecks('Final-Factory/ffu#212', run(false) as never, (id) => (id === 'm3' ? false : true));
  assert.equal(off.green, true);
  const on = await ghChecks('Final-Factory/ffu#212', run(true) as never, () => true);
  assert.notEqual(on.green, true);
  assert.notEqual(on.done, true);
});

// w3272: Final-Factory/ffu #318's run 42254706033 as the portal read it at 16:47Z (GitHub's jobs API, read 2026-11-06 23:3xZ:
// test (ffu-windows) failed 16:46:56Z, both macOS legs queued with every m3 runner offline, the Linux legs still going).
const JOBS_318_WINDOWS_RED = [
  { name: 'check', status: 'in_progress', conclusion: null, labels: ['self-hosted', 'ffu-linux'] },
  { name: 'test (macOS)', status: 'queued', conclusion: null, labels: ['self-hosted', 'macOS'] },
  { name: 'hashcheck (ffu-windows)', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-windows'] },
  { name: 'hashcheck (macOS)', status: 'queued', conclusion: null, labels: ['self-hosted', 'macOS'] },
  { name: 'test (ffu-windows)', status: 'completed', conclusion: 'failure', labels: ['self-hosted', 'ffu-windows'] },
  { name: 'hashcheck (ffu-linux)', status: 'queued', conclusion: null, labels: ['self-hosted', 'ffu-linux'] },
  { name: 'lint', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-linux'] },
  { name: 'check-release', status: 'queued', conclusion: null, labels: ['self-hosted', 'ffu-linux'] },
  { name: 'release', status: 'completed', conclusion: 'skipped', labels: [] },
];
// w3272: Final-Factory/ffu #292's run 42249832978 when the portal settled it green at 16:38Z (every leg but macOS done).
const JOBS_292_GREEN = [
  { name: 'hashcheck (macOS)', status: 'queued', conclusion: null, labels: ['self-hosted', 'macOS'] },
  { name: 'test (macOS)', status: 'queued', conclusion: null, labels: ['self-hosted', 'macOS'] },
  { name: 'check', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-linux'] },
  { name: 'lint', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-linux'] },
  { name: 'test (ffu-windows)', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-windows'] },
  { name: 'hashcheck (ffu-windows)', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-windows'] },
  { name: 'hashcheck (ffu-linux)', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-linux'] },
  { name: 'check-release', status: 'completed', conclusion: 'success', labels: ['self-hosted', 'ffu-linux'] },
  { name: 'release', status: 'completed', conclusion: 'skipped', labels: [] },
];

/** The portal's gh as it is (statusCheckRollup refused, w829), one unfinished run with `jobs`, the runner list `runners` or refused. */
const portalGh = (jobs: object[], runners?: object) => async (_cmd: string, args: string[]) => {
  const a = args.join(' ');
  if (a.includes('statusCheckRollup')) return { code: 1, stdout: '', stderr: 'Resource not accessible by personal access token' };
  if (a.includes('state,headRefOid')) return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) }), stderr: '' };
  if (a.includes('/actions/runners')) return runners ? { code: 0, stdout: JSON.stringify(runners), stderr: '' } : { code: 1, stdout: '', stderr: 'HTTP 403' };
  if (a.includes('/jobs')) return { code: 0, stdout: JSON.stringify({ jobs }), stderr: '' };
  if (a.includes('actions/runs?head_sha')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 42254706033, name: 'ci', status: 'in_progress', conclusion: null }] }), stderr: '' };
  return { code: 1, stdout: '', stderr: `unexpected ${a}` };
};
const m3 = (on: boolean) => (id: string) => (id === 'm3' ? on : true);

test('w3272: a failed Windows leg with the macOS legs queued ends the portal CI wait at once, red (ffu #318)', async () => {
  for (const [why, run, online] of [
    ['runner list refused, m3 offline (as on the portal)', portalGh(JOBS_318_WINDOWS_RED), m3(false)],
    ['runner list read, m3 offline', portalGh(JOBS_318_WINDOWS_RED, RUNNERS_M3_OFF), m3(false)],
    ['m3 online: its legs would run, but the run is red already', portalGh(JOBS_318_WINDOWS_RED, RUNNERS_M3_ON), m3(true)],
  ] as const) {
    const s = await ghChecks('Final-Factory/ffu#318', run as never, online);
    assert.equal(s.done, true, why);
    assert.notEqual(s.green, true, why);
    assert.match(s.text, /1 of 1 workflow runs failed \(ci \(test \(ffu-windows\) failed/, why);
  }
});

test('w3272: every leg that can run green with the macOS legs queued ends the portal CI wait, green (ffu #292)', async () => {
  const s = await ghChecks('Final-Factory/ffu#292', portalGh(JOBS_292_GREEN) as never, m3(false));
  assert.equal(s.done, true);
  assert.equal(s.green, true);
  assert.match(s.text, /2 macOS legs still queued/);
  const on = await ghChecks('Final-Factory/ffu#292', portalGh(JOBS_292_GREEN, RUNNERS_M3_ON) as never, m3(true));
  assert.equal(on.done, false, 'the m3 online: its legs will run, so they are waited for');
});

test('w3272: ff-pr reads a failed leg as a red run at once, the m3 on or off', () => {
  for (const runners of [RUNNERS_M3_OFF, RUNNERS_M3_ON]) {
    const runs: WorkflowRun[] = [{ databaseId: 42254706033, name: 'ci', workflowName: 'ci', status: 'in_progress' }];
    assert.equal(settleAwayRuns({ run: fakeGh(runners, JOBS_318_WINDOWS_RED) }, 'Final-Factory/ffu', runs), 0);
    assert.equal(runs[0].status, 'completed');
    assert.equal(runs[0].conclusion, 'failure');
    assert.match(String(runs[0].name), /test \(ffu-windows\) failed/);
  }
  const game: WorkflowRun[] = [{ databaseId: 1, name: 'ci', workflowName: 'ci', status: 'in_progress' }];
  settleAwayRuns({ run: fakeGh(RUNNERS_M3_OFF, JOBS_318_WINDOWS_RED) }, 'Final-Factory/FinalFactory', game);
  assert.equal(game[0].status, 'in_progress', 'repositories without away labels keep waiting for the run');
});

test('w3272: the rollup reading ends an ffu wait on a failed check while others still run; other repositories wait', () => {
  const rollup = JOBS_318_WINDOWS_RED.map((j) => ({ name: j.name, status: j.status.toUpperCase(), conclusion: j.conclusion?.toUpperCase() }));
  const s = checksState({ state: 'OPEN', statusCheckRollup: rollup }, 'Final-Factory/ffu#318', ['macOS']);
  assert.equal(s.done, true);
  assert.notEqual(s.green, true);
  assert.match(s.text, /test \(ffu-windows\)/);
  assert.equal(checksState({ state: 'OPEN', statusCheckRollup: rollup }, 'Final-Factory/FinalFactory#1', []).done, false);
});

// w6828: w6824 moves the machines' ffu runners to the organization runner group ffu-machines. Read 2026-11-28 (gh api, read
// only): the organization list held only ffbox's runners (ffghr-loth2400-*, labels ffgithubrunners or ffu-linux), the
// repository's every machine runner, ffu-m3 among them. Once ffu-m3 moves, only the organization list shows it.
const REPO_AFTER_MOVE = { total_count: 2, runners: [
  { id: 1, name: 'ffu-biscuit', status: 'online', labels: [{ name: 'self-hosted' }, { name: 'ffu-linux' }] },
  { id: 2, name: 'ffu-beast', status: 'online', labels: [{ name: 'self-hosted' }, { name: 'ffu-windows' }] },
] };
const orgList = (m3: 'online' | 'offline') => ({ total_count: 3, runners: [
  { id: 30, name: 'ffghr-loth2400-ffu1-69d81031', status: 'online', labels: [{ name: 'Linux' }, { name: 'ffu-linux' }, { name: 'ffu-ffbox' }] },
  { id: 31, name: 'ffu-m3', status: m3, labels: [{ name: 'self-hosted' }, { name: 'macOS' }] },
  { id: 32, name: 'ffu-m3-2', status: 'offline', labels: [{ name: 'self-hosted' }, { name: 'macOS' }] },
] });
/** gh as the runner reads see it: the repository's list `own`, the organization's `org` (undefined: refused, HTTP 403). */
const twoLists = (own: object | undefined, org: object | undefined, jobs: object[] = JOBS_ONLY_MAC) => {
  const calls: string[] = [];
  const answer = (a: string): { code: number; out: string; err: string } | undefined => {
    calls.push(a);
    let body: object | undefined;
    if (a.includes('orgs/Final-Factory/actions/runners')) body = org;
    else if (a.includes('repos/Final-Factory/ffu/actions/runners')) body = own;
    else return undefined;
    return body ? { code: 0, out: JSON.stringify(body), err: '' } : { code: 1, out: '', err: 'gh: Resource not accessible by personal access token (HTTP 403)' };
  };
  const sync = (cmd: string, args: string[]) => {
    const a = args.join(' ');
    const r = answer(a);
    if (r) return r;
    if (a.includes('/jobs')) return { code: 0, out: JSON.stringify({ jobs }), err: '' };
    return { code: 1, out: '', err: `unexpected ${cmd} ${a}` };
  };
  const portal = async (_cmd: string, args: string[]) => {
    const a = args.join(' ');
    const r = answer(a);
    if (r) return { code: r.code, stdout: r.out, stderr: r.err };
    if (a.includes('statusCheckRollup')) return { code: 1, stdout: '', stderr: 'Resource not accessible by personal access token' };
    if (a.includes('state,headRefOid')) return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'c'.repeat(40) }), stderr: '' };
    if (a.includes('/jobs')) return { code: 0, stdout: JSON.stringify({ jobs }), stderr: '' };
    if (a.includes('actions/runs?head_sha')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 7, name: 'ci', status: 'in_progress', conclusion: null }] }), stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${a}` };
  };
  return { sync, portal, calls };
};
const ciRun = (): WorkflowRun[] => [{ databaseId: 42126190535, name: 'ci', workflowName: 'ci', status: 'in_progress' }];

test('w6828: ffu-m3 only in the organization list, offline: macOS is away for ff-pr and the portal; online: not', async () => {
  assert.deepEqual(awayLabels(mergeRunners(REPO_AFTER_MOVE, orgList('offline')), ['macOS']), ['macOS']);
  assert.deepEqual(awayLabels(mergeRunners(REPO_AFTER_MOVE, orgList('online')), ['macOS']), []);
  // Before w6828 only the repository's list was read: no runner with macOS, so not away.
  assert.deepEqual(offlineLabels(REPO_AFTER_MOVE, ['macOS']), []);
  const off = twoLists(REPO_AFTER_MOVE, orgList('offline'));
  const runs = ciRun();
  assert.equal(settleAwayRuns({ run: off.sync }, 'Final-Factory/ffu', runs), 2);
  assert.equal(runs[0].conclusion, 'success');
  assert.ok(off.calls.some((a) => a.includes('orgs/Final-Factory/actions/runners?per_page=100')), off.calls.join('\n'));
  const on = ciRun();
  assert.equal(settleAwayRuns({ run: twoLists(REPO_AFTER_MOVE, orgList('online')).sync }, 'Final-Factory/ffu', on), 0);
  assert.equal(on[0].status, 'in_progress');
  // The portal, with FF Factory's link to the m3 up: the runner lists decide, not the machine link.
  const s = await ghChecks('Final-Factory/ffu#401', twoLists(REPO_AFTER_MOVE, orgList('offline')).portal as never, m3(true));
  assert.equal(s.green, true);
  assert.match(s.text, /2 macOS legs/);
  const s2 = await ghChecks('Final-Factory/ffu#401', twoLists(REPO_AFTER_MOVE, orgList('online')).portal as never, m3(true));
  assert.notEqual(s2.done, true);
});

test('w6828: an organization list refused keeps the repository list alone (today), and is not asked again for a while', async () => {
  const off = ciRun();
  assert.equal(settleAwayRuns({ run: twoLists(RUNNERS_M3_OFF, undefined).sync }, 'Final-Factory/ffu', off), 2);
  const on = ciRun();
  assert.equal(settleAwayRuns({ run: twoLists(RUNNERS_M3_ON, undefined).sync }, 'Final-Factory/ffu', on), 0);
  // The portal: the m3's link says offline, but the repository's list shows ffu-m3 online, so the list wins as before.
  const reads = { refused: new Map<string, number>() };
  const g = twoLists(RUNNERS_M3_ON, undefined);
  const s = await ghChecks('Final-Factory/ffu#402', g.portal as never, m3(false), reads);
  assert.notEqual(s.done, true);
  assert.equal([...reads.refused.keys()].some((k) => k.includes('Final-Factory org runners')), true);
  const before = g.calls.filter((a) => a.includes('orgs/')).length;
  await ghChecks('Final-Factory/ffu#402', g.portal as never, m3(false), reads);
  assert.equal(g.calls.filter((a) => a.includes('orgs/')).length, before, 'a refused organization list is remembered (w3758)');
  const s3 = await ghChecks('Final-Factory/ffu#402', twoLists(RUNNERS_M3_OFF, undefined).portal as never, m3(true));
  assert.equal(s3.green, true);
  // Both lists refused: the machine link alone, as before.
  assert.equal((await ghChecks('Final-Factory/ffu#402', twoLists(undefined, undefined).portal as never, m3(false))).green, true);
  assert.notEqual((await ghChecks('Final-Factory/ffu#402', twoLists(undefined, undefined).portal as never, m3(true))).done, true);
});

test('w6828: no listed runner carries the label: the machine link answers instead of "not away"', async () => {
  const none = { runners: REPO_AFTER_MOVE.runners };
  assert.deepEqual(awayLabels(none, ['macOS'], m3(false)), ['macOS']);
  assert.deepEqual(awayLabels(none, ['macOS'], m3(true)), []);
  assert.deepEqual(awayLabels(none, ['macOS'], () => undefined), []);
  assert.deepEqual(awayLabels(none, ['macOS']), [], 'ff-pr has no machine link: not away');
  // A label some runner carries goes by the runners, whatever the machine link says.
  assert.deepEqual(awayLabels(RUNNERS_M3_ON, ['macOS'], m3(false)), []);
  const g = twoLists(none, { total_count: 0, runners: [] });
  assert.equal((await ghChecks('Final-Factory/ffu#403', g.portal as never, m3(false))).green, true);
  assert.notEqual((await ghChecks('Final-Factory/ffu#403', g.portal as never, m3(true))).done, true);
});

test('w6828: the two lists merge each runner once, and a list of more than 100 runners is read page by page', () => {
  const both = mergeRunners({ runners: [{ id: 1, name: 'a' }, { name: 'b' }] }, { runners: [{ id: 1, name: 'a' }, { name: 'b' }, { id: 3, name: 'c' }] }, undefined);
  assert.deepEqual(both.runners.map((r) => r.name), ['a', 'b', 'c']);
  const full = { total_count: 150, runners: Array.from({ length: 100 }, (_, i) => ({ id: i })) };
  assert.equal(nextRunnerPage(1, full, 100), 2);
  assert.equal(nextRunnerPage(2, { total_count: 150, runners: full.runners.slice(0, 50) }, 150), undefined);
  assert.equal(nextRunnerPage(1, { total_count: 100, runners: full.runners }, 100), undefined);
  assert.equal(nextRunnerPage(RUNNER_PAGES, full, 500), undefined);
  // ff-pr reads the second page of an organization list of 101 runners and finds ffu-m3 there.
  const page2 = { total_count: 101, runners: [{ id: 999, name: 'ffu-m3', status: 'offline', labels: [{ name: 'macOS' }] }] };
  const page1 = { total_count: 101, runners: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `r${i}`, status: 'online', labels: [{ name: 'ffu-linux' }] })) };
  const run = (_cmd: string, args: string[]) => {
    const a = args.join(' ');
    if (a.includes('orgs/') && a.includes('page=2')) return { code: 0, out: JSON.stringify(page2), err: '' };
    if (a.includes('orgs/')) return { code: 0, out: JSON.stringify(page1), err: '' };
    if (a.includes('repos/Final-Factory/ffu/actions/runners')) return { code: 0, out: JSON.stringify(REPO_AFTER_MOVE), err: '' };
    if (a.includes('/jobs')) return { code: 0, out: JSON.stringify({ jobs: JOBS_ONLY_MAC }), err: '' };
    return { code: 1, out: '', err: `unexpected ${a}` };
  };
  assert.equal(settleAwayRuns({ run }, 'Final-Factory/ffu', ciRun()), 2);
});

test('w6830: a runner list whose later page fails is unreadable, not whole (an online runner may sit on the unread page)', async () => {
  const page1 = { total_count: 101, runners: [
    { id: 31, name: 'ffu-m3', status: 'offline', labels: [{ name: 'macOS' }] },
    ...Array.from({ length: 99 }, (_, i) => ({ id: 100 + i, name: `r${i}`, status: 'online', labels: [{ name: 'ffu-linux' }] })),
  ] };
  const answer = (a: string) => {
    if (a.includes('orgs/') && a.includes('page=2')) return { code: 1, out: '', err: 'gh: Server Error (HTTP 502)' };
    if (a.includes('orgs/')) return { code: 0, out: JSON.stringify(page1), err: '' };
    if (a.includes('repos/Final-Factory/ffu/actions/runners')) return { code: 0, out: JSON.stringify(REPO_AFTER_MOVE), err: '' };
    if (a.includes('/jobs')) return { code: 0, out: JSON.stringify({ jobs: JOBS_ONLY_MAC }), err: '' };
    return undefined;
  };
  const sync = (_cmd: string, args: string[]) => answer(args.join(' ')) ?? { code: 1, out: '', err: 'unexpected' };
  const runs = ciRun();
  assert.equal(settleAwayRuns({ run: sync }, 'Final-Factory/ffu', runs), 0, 'ff-pr: the cut-short org list is dropped, no runner carries macOS');
  assert.equal(runs[0].status, 'in_progress');
  const portal = async (_cmd: string, args: string[]) => {
    const a = args.join(' ');
    const r = a.includes('/actions/runners') ? answer(a) : undefined;
    if (r) return { code: r.code, stdout: r.out, stderr: r.err };
    if (a.includes('statusCheckRollup')) return { code: 1, stdout: '', stderr: 'Resource not accessible by personal access token' };
    if (a.includes('state,headRefOid')) return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'd'.repeat(40) }), stderr: '' };
    if (a.includes('/jobs')) return { code: 0, stdout: JSON.stringify({ jobs: JOBS_ONLY_MAC }), stderr: '' };
    if (a.includes('actions/runs?head_sha')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [{ id: 7, name: 'ci', status: 'in_progress', conclusion: null }] }), stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${a}` };
  };
  // The portal: the org list is dropped, the repository's carries no macOS, so the machine link (up) answers: not away.
  assert.notEqual((await ghChecks('Final-Factory/ffu#404', portal as never, m3(true))).done, true);
});

test('w7959: the away label is GitHub\'s own macOS, on the m3; the old ffu-macos label is no longer read', () => {
  assert.deepEqual(awayLabelsOf('Final-Factory/ffu'), ['macOS']);
  assert.deepEqual(offlineByMachine(['macOS'], (id) => (id === 'm3' ? false : true)), ['macOS']);
  assert.deepEqual(offlineByMachine(['ffu-macos'], () => false), [], 'ffu-macos is no machine of FF Factory\'s any more');
  // A macOS leg as ffu's workflow now asks for one: runs-on [self-hosted, ffu, macOS].
  assert.equal(isAwayLeg({ name: 'test (macOS)', status: 'queued', labels: ['self-hosted', 'ffu', 'macOS'] }, ['macOS']), true);
  assert.equal(isAwayLeg({ name: 'test (Windows)', status: 'queued', labels: ['self-hosted', 'ffu', 'Windows'] }, ['macOS']), false);
});
