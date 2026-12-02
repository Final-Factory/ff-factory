import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BatchReverts, PENDING_MS, ghReverts, type RevertGh } from './batchRevert.ts';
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
  mergeFails?: string;
  async open(repo: string, pr: number, title: string | undefined, body: string) {
    this.calls.push(`open ${repo}#${pr} ${title ?? '-'} ${body.split('\n')[0]}`);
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
  let now = NOW;
  const make = () => new BatchReverts({ dataDir: dir, person: () => 'ben', toOps: (t) => void ops.push(t), merged: (p, h) => void merged.push(`${p.revert} ${h.slice(0, 7)}`), gh, now: () => now });
  return { gh, ops, merged, make, later: (ms: number) => (now += ms) };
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
