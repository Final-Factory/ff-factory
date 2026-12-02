import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BatchReverts, MERGE_TRIES, PENDING_MS, ghReverts, passingRefusal, type RevertGh } from './batchRevert.ts';
import type { CiState } from './blockerWatch.ts';
import type { RunResult } from './proc.ts';

/**
 * w7754: a batch culprit's revert is a pull request FF Factory opens (GraphQL revertPullRequest) and merges on green, in the
 * game repo and ffu alike; red, closed, conflicting, refused or late goes to the ops people, once. GitHub is faked.
 */

const REPO = 'Final-Factory/FinalFactory';
const HEAD = 'e'.repeat(40);
const NOW = Date.parse('2026-12-02T20:00:00Z');

class FakeGh implements RevertGh {
  calls: string[] = [];
  next = 5000;
  openFails?: string;
  views = new Map<number, { state: string; head: string; mergeable?: string } | Error>();
  ci = new Map<number, CiState>();
  /** Checks by head, when set: a head missing here reads red (so reading another head than the one viewed shows). */
  ciAt?: Map<string, CiState>;
  mergeFails?: string;
  /** Run inside open(), before GitHub answers (what a crash there would leave on disk). */
  during?: () => void;
  async open(repo: string, pr: number, title: string | undefined, body: string) {
    this.calls.push(`open ${repo}#${pr} ${title ?? '-'} ${body.split('\n')[0]}`);
    this.during?.();
    if (this.openFails) throw new Error(this.openFails);
    const n = this.next++;
    this.views.set(n, { state: 'OPEN', head: HEAD, mergeable: 'MERGEABLE' });
    return { number: n, url: `https://github.com/${repo}/pull/${n}` };
  }
  async view(_repo: string, pr: number) {
    this.calls.push(`view ${pr}`);
    const v = this.views.get(pr);
    if (v instanceof Error) throw v;
    return v ?? { state: 'OPEN', head: HEAD };
  }
  async checks(ref: string, head: string) {
    this.calls.push(`checks ${ref} ${head.slice(0, 7)}`);
    if (this.ciAt) return this.ciAt.get(head) ?? { done: true, failed: `no checks at ${head.slice(0, 7)}`, text: 'red' };
    return this.ci.get(Number(ref.split('#')[1])) ?? { done: false, text: 'running' };
  }
  async merge(repo: string, pr: number, head: string) {
    this.calls.push(`merge ${repo}#${pr} ${head.slice(0, 7)}`);
    if (this.mergeFails) throw new Error(this.mergeFails);
  }
}

function setup(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-br-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const gh = new FakeGh();
  const ops: string[] = [];
  const merged: string[] = [];
  const told: { id: string; mark: string; line: string; text: string }[] = [];
  let now = NOW;
  const make = () => new BatchReverts({ dataDir: dir, person: () => 'ben', toOps: (t) => void ops.push(t), merged: (p, h) => void merged.push(`${p.revert} ${h.slice(0, 7)}`), toRequest: (id, a) => void told.push({ id, ...a }), gh, now: () => now });
  return { dir, gh, ops, merged, told, make, later: (ms: number) => (now += ms) };
}

const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
  const warn = console.warn;
  const log = console.log;
  console.warn = () => {};
  console.log = () => {};
  try {
    return await f();
  } finally {
    console.warn = warn;
    console.log = log;
  }
};

test('w7754: a revert is opened once per culprit PR, also across a restart; merged on green at its head', async (t) => {
  const s = setup(t);
  const r = s.make();
  const a = await quiet(() => r.open({ repo: REPO, pr: 1234, body: 'Reverts #1234.\nmore', by: 'the master batch run 7' }));
  assert.deepEqual(a, { ok: true, number: 5000, url: `https://github.com/${REPO}/pull/5000`, repeat: false });
  assert.deepEqual(await r.open({ repo: REPO, pr: 1234, body: 'x', by: 'the master batch run 8' }), { ok: true, number: 5000, url: `https://github.com/${REPO}/pull/5000`, repeat: true });
  assert.deepEqual(await s.make().open({ repo: REPO, pr: 1234, body: 'x', by: 'again' }), { ok: true, number: 5000, url: `https://github.com/${REPO}/pull/5000`, repeat: true }, 'kept in batch-reverts.json');
  assert.equal(s.gh.calls.filter((c) => c.startsWith('open')).length, 1);
  assert.equal(s.gh.calls[0], `open ${REPO}#1234 - Reverts #1234.`);
  // Pending: nothing merged, nobody told.
  assert.deepEqual(await r.tick(), []);
  s.gh.ci.set(5000, { done: true, green: true, text: 'all green', head: HEAD });
  const did = await quiet(() => s.make().tick());
  assert.deepEqual(did, [`${REPO}#5000: merged on green`]);
  assert.ok(s.gh.calls.includes(`merge ${REPO}#5000 ${HEAD.slice(0, 7)}`));
  assert.deepEqual(s.merged, [`5000 ${HEAD.slice(0, 7)}`]);
  assert.deepEqual(s.ops, []);
  assert.deepEqual(s.make().pending(), [], 'dropped once merged');
  // A later verdict on the same PR opens nothing again: a person reads it.
  const again = await s.make().open({ repo: REPO, pr: 1234, body: 'x', by: 'later' });
  assert.equal(again.ok, false);
});

test('w7754: red, closed, conflicting or a refused merge is never merged and tells the ops people once; merged by a person drops out', async (t) => {
  const s = setup(t);
  const r = s.make();
  await quiet(async () => {
    for (const pr of [1, 2, 3, 4, 5]) await r.open({ repo: REPO, pr, body: 'b', by: `run ${pr}` });
  });
  s.gh.ci.set(5000, { done: true, failed: 'Test in editmode', text: 'red' });
  s.gh.views.set(5001, { state: 'CLOSED', head: HEAD });
  s.gh.views.set(5002, { state: 'OPEN', head: HEAD, mergeable: 'CONFLICTING' });
  s.gh.views.set(5003, { state: 'MERGED', head: HEAD });
  s.gh.ci.set(5004, { done: true, green: true, text: 'green' });
  s.gh.mergeFails = 'Pull request is not mergeable';
  const did = await quiet(() => r.tick());
  assert.deepEqual(did, [`${REPO}#5000: red, ops told`, `${REPO}#5001: closed, ops told`, `${REPO}#5002: conflicts, ops told`, `${REPO}#5003: merged (not by FF Factory)`, `${REPO}#5004: merge refused, ops told`]);
  assert.equal(s.ops.length, 4);
  assert.ok(s.ops.every((o) => o.startsWith('[batch revert] A person must look:')));
  assert.match(s.ops[0], /#5000 .* revert of PR #1, which run 1 named as the culprit, went red, so it was not merged: Test in editmode/);
  assert.equal(s.gh.calls.filter((c) => c.startsWith('merge')).length, 1, 'only the green one was tried');
  assert.deepEqual(r.pending(), []);
  assert.deepEqual(await r.tick(), [], 'each once');
});

test('w7754: a revert whose checks are still pending after PENDING_MS tells the ops people once and keeps waiting', async (t) => {
  const s = setup(t);
  const r = s.make();
  await quiet(() => r.open({ repo: REPO, pr: 9, body: 'b', by: 'run 9' }));
  s.later(PENDING_MS + 1000);
  assert.deepEqual(await r.tick(), [`${REPO}#5000: checks still pending, ops told`]);
  assert.deepEqual(await r.tick(), []);
  assert.equal(s.ops.length, 1);
  s.gh.ci.set(5000, { done: true, green: true, text: 'green' });
  assert.deepEqual(await quiet(() => r.tick()), [`${REPO}#5000: merged on green`]);
});

test('w7754: a revert GitHub refuses to open answers why and is not asked for again', async (t) => {
  const s = setup(t);
  s.gh.openFails = 'This pull request cannot be reverted automatically';
  const r = s.make();
  const a = await quiet(() => r.open({ repo: REPO, pr: 77, body: 'b', by: 'run' }));
  assert.equal(a.ok, false);
  assert.match(!a.ok ? a.why : '', /cannot be reverted automatically/);
  s.gh.openFails = undefined;
  const b = await r.open({ repo: REPO, pr: 77, body: 'b', by: 'run' });
  assert.equal(b.ok, false);
  assert.equal(s.gh.calls.filter((c) => c.startsWith('open')).length, 1);
});

test('w7754: ghReverts asks GraphQL for the PR id, then revertPullRequest; refuses a PR that is not merged; merges at the head', async () => {
  const calls: string[][] = [];
  let state = 'MERGED';
  const run = async (_cmd: string, args: string[]): Promise<RunResult> => {
    calls.push(args);
    const q = args.find((a) => a.startsWith('query=')) ?? '';
    if (q.includes('repository(')) return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { id: 'PR_kw1', state } } } }), stderr: '' };
    if (q.includes('revertPullRequest')) return { code: 0, stdout: JSON.stringify({ data: { revertPullRequest: { revertPullRequest: { number: 4600, url: 'https://github.com/o/r/pull/4600' } } } }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const gh = ghReverts(() => run);
  assert.deepEqual(await gh.open('Final-Factory/FinalFactory', 4589, undefined, 'Reverts #4589.'), { number: 4600, url: 'https://github.com/o/r/pull/4600' });
  assert.ok(calls[0].includes('o=Final-Factory') && calls[0].includes('n=FinalFactory') && calls[0].includes('p=4589'));
  assert.ok(calls[1].includes('id=PR_kw1') && calls[1].includes('b=Reverts #4589.') && !calls[1].some((a) => a.startsWith('t=')));
  state = 'OPEN';
  await assert.rejects(gh.open('Final-Factory/FinalFactory', 4590, 'T', 'b'), /is OPEN, so there is no merge to revert/);
  await gh.merge('Final-Factory/ffu', 12, HEAD);
  assert.deepEqual(calls.at(-1), ['pr', 'merge', '12', '-R', 'Final-Factory/ffu', '--merge', '--match-head-commit', HEAD]);
});

// ---------------------------------------------------------------- w7779's review of #1878

test('w7754: the culprit is recorded on disk before GitHub is asked, so a crash mid-call never opens a second revert', async (t) => {
  const s = setup(t);
  let seen: unknown;
  s.gh.during = () => {
    seen = JSON.parse(fs.readFileSync(path.join(s.dir, 'batch-reverts.json'), 'utf8')).opened;
  };
  await quiet(() => s.make().open({ repo: REPO, pr: 41, body: 'b', by: 'run' }));
  assert.deepEqual(seen, [`${REPO.toLowerCase()}#41`]);
  // A portal that died inside that call comes back with no pending revert but the key: it asks GitHub nothing again.
  fs.writeFileSync(path.join(s.dir, 'batch-reverts.json'), JSON.stringify({ v: 1, pending: [], opened: seen }));
  const again = await s.make().open({ repo: REPO, pr: 41, body: 'b', by: 'run 2' });
  assert.equal(again.ok, false);
  assert.equal(s.gh.calls.filter((c) => c.startsWith('open')).length, 1);
});

test('w7754: the checks are read, and the merge made, at the head the pull request was viewed at', async (t) => {
  const s = setup(t);
  const NEW = 'b'.repeat(40);
  const r = s.make();
  await quiet(() => r.open({ repo: REPO, pr: 42, body: 'b', by: 'run' }));
  s.gh.views.set(5000, { state: 'OPEN', head: NEW, mergeable: 'MERGEABLE' });
  s.gh.ciAt = new Map([[NEW, { done: true, green: true, text: 'green' }], [HEAD, { done: false, text: 'running' }]]);
  assert.deepEqual(await quiet(() => r.tick()), [`${REPO}#5000: merged on green`]);
  assert.ok(s.gh.calls.includes(`checks ${REPO}#5000 ${NEW.slice(0, 7)}`), s.gh.calls.join('; '));
  assert.deepEqual(s.gh.calls.filter((c) => c.startsWith('merge')), [`merge ${REPO}#5000 ${NEW.slice(0, 7)}`]);
  // Green at an older head only: not merged.
  await quiet(() => r.open({ repo: REPO, pr: 43, body: 'b', by: 'run' }));
  s.gh.views.set(5001, { state: 'OPEN', head: NEW, mergeable: 'MERGEABLE' });
  s.gh.ciAt = new Map([[HEAD, { done: true, green: true, text: 'green' }], [NEW, { done: false, text: 'running' }]]);
  assert.deepEqual(await r.tick(), []);
  assert.equal(s.gh.calls.filter((c) => c.startsWith('merge')).length, 1);
});

test('w7754: a merge refusal that passes is tried again, up to MERGE_TRIES, before a person hears', async (t) => {
  const s = setup(t);
  const r = s.make();
  await quiet(() => r.open({ repo: REPO, pr: 44, body: 'b', by: 'run' }));
  r.attach(REPO, 44, ['w901']);
  s.gh.ci.set(5000, { done: true, green: true, text: 'green' });
  s.gh.mergeFails = 'GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)';
  assert.match((await quiet(() => r.tick()))[0], /merge refused for now .* tried again$/);
  assert.deepEqual([s.ops, s.told, r.pending().length], [[], [], 1]);
  s.gh.mergeFails = undefined;
  assert.deepEqual(await quiet(() => r.tick()), [`${REPO}#5000: merged on green`]);
  // Refused every time: told after MERGE_TRIES tries in all.
  await quiet(() => r.open({ repo: REPO, pr: 45, body: 'b', by: 'run' }));
  s.gh.ci.set(5001, { done: true, green: true, text: 'green' });
  s.gh.mergeFails = 'HTTP 502: Bad Gateway';
  for (let i = 1; i < MERGE_TRIES; i++) await quiet(() => r.tick());
  assert.equal(s.ops.length, 0);
  assert.deepEqual(await quiet(() => r.tick()), [`${REPO}#5001: merge refused, ops told`]);
  assert.match(s.ops[0], new RegExp(`refused the merge ${MERGE_TRIES} times: HTTP 502`));
  assert.ok(passingRefusal('Required status check "Test in editmode" is expected.'));
  assert.ok(!passingRefusal('Pull request is not mergeable: the merge commit cannot be cleanly created.'));
  // gh's line for a blocked merge state (a required check not reported yet), w7781's review.
  assert.ok(passingRefusal('X Pull request Final-Factory/FinalFactory#4600 is not mergeable: the base branch policy prohibits the merge.'));
  // A PR number like #503 is not a 503.
  assert.ok(!passingRefusal('X Pull request Final-Factory/FinalFactory#503 is not mergeable: the merge commit cannot be cleanly created.'));
});

test('w7754: a revert FF Factory will not merge tells the culprit requests attach() named to revert by hand; a late one does not', async (t) => {
  const s = setup(t);
  const r = s.make();
  await quiet(async () => {
    await r.open({ repo: REPO, pr: 46, body: 'b', by: 'the master batch run 7' });
    await r.open({ repo: REPO, pr: 47, body: 'b', by: 'run 8' });
  });
  r.attach(REPO, 46, ['w901']);
  r.attach(REPO, 46, ['w901', 'w700']);
  r.attach(REPO, 99, ['w555']);
  assert.deepEqual(s.make().pending()[0].tell, ['w901', 'w700'], 'kept on disk');
  s.later(PENDING_MS + 1000);
  await r.tick();
  assert.equal(s.ops.length, 2);
  assert.equal(s.told.length, 0, 'still pending: it may merge, so nobody reverts beside it');
  s.gh.ci.set(5000, { done: true, failed: 'Test in editmode', text: 'red' });
  s.gh.ci.set(5001, { done: true, failed: 'Test in editmode', text: 'red' });
  await quiet(() => r.tick());
  assert.deepEqual(s.told.map((x) => x.id), ['w901', 'w700']);
  assert.equal(s.told[0].mark, 'batch revert PR #5000 of PR #46 not merged');
  assert.match(s.told[0].text, /PR #5000 .* went red, so it was not merged: Test in editmode\. FF Factory will not merge it, so revert PR #46 by hand now/);
  assert.match(s.ops[2], /w901, w700 were told to revert it by hand\.$/);
  assert.match(s.ops[3], /No culprit request takes it, so a person reverts it\.$/);
});

test('w7754: the ops line says who was really told; a revert that cannot be read reaches the ops people once it is PENDING_MS old', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-br-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const gh = new FakeGh();
  const ops: string[] = [];
  let now = NOW;
  const r = new BatchReverts({ dataDir: dir, person: () => 'ben', toOps: (x) => void ops.push(x), toRequest: (id) => (id === 'w2' ? false : 'unblocked'), gh, now: () => now });
  await quiet(async () => {
    await r.open({ repo: REPO, pr: 50, body: 'b', by: 'run' });
    await r.open({ repo: REPO, pr: 51, body: 'b', by: 'run' });
  });
  r.attach(REPO, 50, ['w1', 'w2']);
  r.attach(REPO, 51, ['w2']);
  gh.ci.set(5000, { done: true, failed: 'Test in editmode', text: 'red' });
  gh.ci.set(5001, { done: true, failed: 'Test in editmode', text: 'red' });
  await quiet(() => r.tick());
  assert.match(ops[0], /w1 \(unblocked\) was told to revert it by hand\. w2 could not be told \(closed another way, or gone\)\.$/);
  assert.match(ops[1], /w2 could not be told \(closed another way, or gone\)\. No culprit request takes it, so a person reverts it\.$/);
  // Unreadable: quiet until PENDING_MS, then the ops people once, and it keeps waiting.
  await quiet(() => r.open({ repo: REPO, pr: 52, body: 'b', by: 'run' }));
  gh.views.set(5002, new Error('HTTP 502: Bad Gateway'));
  assert.deepEqual(await quiet(() => r.tick()), []);
  now += PENDING_MS + 1000;
  assert.deepEqual(await quiet(() => r.tick()), [`${REPO}#5002: unreadable, ops told`]);
  assert.deepEqual(await quiet(() => r.tick()), []);
  assert.equal(ops.length, 3);
  assert.match(ops[2], /could not be read for over 3 hours \(HTTP 502: Bad Gateway\)\. The culprit's request is not told yet/);
  assert.equal(r.pending().length, 1);
});
