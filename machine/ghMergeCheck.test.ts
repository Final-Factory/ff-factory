// w10758: a merge by hand of a pull request held for a pair test is refused before gh runs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ghRpc } from '../server/ghThrottleHub.ts';
import { GroupedRecheck } from '../server/groupedRecheck.ts';
import type { ActionsRun } from '../server/repoCi.ts';
import { ghMergeOf } from '../shared/ghMerge.ts';
import { RpcRefused, RpcUnavailable } from './daemonRpc.ts';
import { MERGE_CHECK_WAIT_MS, mergeRefusal, type MergeCheckDeps } from './ghMergeCheck.ts';

const REPO = 'Final-Factory/ffu';
const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const ENV = { FF_DAEMON_RPC: 'x', FF_DAEMON_TOKEN: 'y' } as NodeJS.ProcessEnv;

/** A real GroupedRecheck with #1 and #2 in a running pair. */
async function pair() {
  const s = { mode: 'on', block: undefined as string | undefined, waiting: true, runs: [{ id: 7, head_sha: `m-${H2}`, status: 'in_progress', conclusion: null }] as ActionsRun[], cancelled: 0 };
  const gr = new GroupedRecheck({
    gh: () => async () => ({ code: 0, stdout: '{}', stderr: '' }),
    mode: () => s.mode,
    mergeBlock: () => s.block,
    log: () => {},
    hasIdleRunner: () => false,
    isStillWaiting: (w) => w !== 'w1' || s.waiting,
    ops: {
      trunkTip: async () => 'main000',
      createBranch: async () => {},
      mergeIntoBranch: async (_g, _c, _b, head) => ({ ok: true, sha: `m-${head}` }),
      deleteBranch: async () => true,
      dispatch: async () => {},
      listRuns: async () => s.runs,
      cancelRun: async () => !!++s.cancelled,
    },
  });
  gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#1`, pr: 1, head: H1, files: [] });
  assert.match(gr.mergeRefusal({ repo: REPO, pr: 1 }) ?? '', /held for a pair test/, 'still waiting for a partner');
  gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#2`, pr: 2, head: H2, files: [] });
  await gr.tick();
  assert.equal(gr.status(`${REPO}#1`, H1), 'running');
  return { gr, s };
}

test('w10758: ghMergeOf reads every way gh merges a pull request, and nothing else', () => {
  const of = (s: string) => ghMergeOf(s.split(' '));
  assert.deepEqual(of('pr merge 12 --merge'), { pr: 12 });
  assert.deepEqual(of('pr merge --merge --match-head-commit abc1234 12'), { pr: 12, head: 'abc1234' });
  assert.deepEqual(of('pr merge -R Final-Factory/ffu --body 99 12'), { pr: 12 });
  assert.deepEqual(of('pr -R Final-Factory/ffu merge 12'), { pr: 12 });
  assert.deepEqual(of('-R Final-Factory/ffu pr merge 12'), { pr: 12 });
  assert.deepEqual(of('pr merge https://github.com/Final-Factory/ffu/pull/12 --auto'), { pr: 12 });
  assert.deepEqual(of('pr merge w1-branch -m'), { selector: 'w1-branch' });
  assert.deepEqual(of('pr merge'), {});
  assert.deepEqual(of(`api -X PUT repos/Final-Factory/ffu/pulls/12/merge -f sha=${H1}`), { pr: 12, head: H1 });
  assert.deepEqual(of('api --method=put /repos/Final-Factory/ffu/pulls/12/merge'), { pr: 12 });
  assert.deepEqual(ghMergeOf(['api', 'graphql', '-f', 'query=mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}']), { graphql: true });
  for (const s of ['pr view 12', 'pr merge --help', 'pr merge 12 --disable-auto', 'api repos/Final-Factory/ffu/pulls/12/merge', 'pr edit 12 --title merge', 'api graphql -f query={viewer{login}}', 'run list'])
    assert.equal(of(s), undefined, s);
});

test('w10758: a held pull request is refused until its pair lets go; another head, a partnerless one and each off switch pass', async () => {
  const { gr, s } = await pair();
  assert.match(gr.mergeRefusal({ repo: 'final-factory/FFU', pr: 1, head: H1 }) ?? '', /#1 is held for a pair test/);
  assert.match(gr.mergeRefusal({ repo: REPO, pr: 1, head: H1.slice(0, 10) }) ?? '', /held/);
  assert.match(gr.mergeRefusal({ graphql: true }) ?? '', /pair tests are running/);
  assert.equal(gr.mergeRefusal({ repo: REPO, pr: 1, head: H2 }), undefined, 'moved past the tested commit');
  assert.equal(gr.mergeRefusal({ repo: REPO, pr: 12 }), undefined, '#12 is not #1');
  s.block = 'off';
  assert.equal(gr.mergeRefusal({ repo: REPO, pr: 1 }), undefined);
  s.block = undefined;
  s.runs = [{ id: 7, head_sha: `m-${H2}`, status: 'completed', conclusion: 'success' }];
  await gr.tick();
  assert.match(gr.mergeRefusal({ repo: REPO, pr: 1 }) ?? '', /held/, 'passed: the merge step takes it');
  gr.noteMerged(`${REPO}#1`, H1, 'sha1');
  assert.equal(gr.mergeRefusal({ repo: REPO, pr: 1 }), undefined);
  s.mode = 'off';
  assert.equal(gr.mergeRefusal({ repo: REPO, pr: 2 }), undefined);
});

test('w10758: a pull request whose request stopped waiting mid-pair stays refused at that commit; its partner does not', async () => {
  const { gr, s } = await pair();
  s.waiting = false;
  await gr.tick();
  assert.equal(gr.status(`${REPO}#1`, H1), 'solo');
  assert.match(gr.mergeRefusal({ repo: REPO, pr: 1, head: H1 }) ?? '', /ff-pr push --merge-base/);
  assert.equal(gr.mergeRefusal({ repo: REPO, pr: 1, head: H2 }), undefined, 'the new head passes');
  assert.equal(gr.mergeRefusal({ repo: REPO, pr: 2, head: H2 }), undefined);
});

test('w10758: a portal that is away stops a merge after 90 s; one that does not know the question, or no daemon, lets it run', async () => {
  let clock = 0;
  let asked = 0;
  const deps = (ask: MergeCheckDeps['ask'], over: Partial<MergeCheckDeps> = {}): MergeCheckDeps => ({
    ask: (b) => (asked++, ask(b)),
    remotes: () => 'remote.origin.url https://github.com/Final-Factory/ffu.git',
    resolve: () => ({ pr: 1, head: H1 }),
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
    ...over,
  });
  const args = ['pr', 'merge', '1'];
  const fail = (e: Error) => async () => {
    throw e;
  };
  assert.match((await mergeRefusal(args, ENV, deps(fail(new RpcUnavailable('no daemon'))))) ?? '', /did not answer for \d+ s.*Nothing was merged/);
  assert.ok(clock <= MERGE_CHECK_WAIT_MS && asked > 5);
  assert.match((await mergeRefusal(args, ENV, deps(fail(new RpcRefused('gh_merge was NOT done: the portal is unreachable right now', 503))))) ?? '', /did not answer/);
  assert.equal(await mergeRefusal(args, ENV, deps(fail(new RpcRefused('gh_merge is not available to this session', 503)))), undefined);
  asked = 0;
  const never = deps(fail(new Error('asked')));
  assert.equal(await mergeRefusal(args, {}, never), undefined, 'a person\'s own shell');
  assert.equal(await mergeRefusal(['pr', 'view', '1'], ENV, never), undefined);
  assert.equal(await mergeRefusal(['pr', 'merge', '1', '-R', 'Final-Factory/ff-factory'], ENV, never), undefined, 'no pairs in that repository');
  assert.equal(await mergeRefusal(['pr', 'merge', 'gone'], ENV, { ...never, resolve: () => undefined }), undefined);
  assert.equal(asked, 0);
  let body: unknown;
  assert.equal(await mergeRefusal(['pr', 'merge'], ENV, deps(async (b) => ((body = b), { refuse: 'held' }))), 'held');
  assert.deepEqual(body, { repo: 'final-factory/ffu', pr: 1, head: H1 });
});

test('w10758: the gh shim itself refuses the merge of a pull request in a running pair, and real gh never runs', { skip: process.platform === 'win32' }, async (t) => {
  const { gr, s } = await pair();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-merge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ran = path.join(dir, 'ran.txt');
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\necho "$@" >> "${ran}"\n`, { mode: 0o755 });
  const accountOf = () => 'acct';
  const runner = () => async () => ({ code: 0, stdout: '', stderr: '' });
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const method = req.url === '/v1/gh/merge' ? 'gh_merge' : req.url === '/v1/gh/permit' ? 'gh_permit' : 'gh_done';
      const text = await ghRpc(method, 's1', JSON.parse(raw), { accountOf, runner, mergeRefusal: (q) => gr.mergeRefusal(q) });
      res.end(JSON.stringify({ ok: true, ...JSON.parse(text) }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const rpc = path.join(dir, 'rpc.json');
  fs.writeFileSync(rpc, JSON.stringify({ v: 1, port: (srv.address() as AddressInfo).port }));
  const gh = (...args: string[]) =>
    new Promise<{ code: number | null; err: string }>((resolve) => {
      const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, FF_DAEMON_RPC: rpc, FF_DAEMON_TOKEN: 't', GH_TOKEN: 'not-a-real-token', FF_GH_THROTTLED: '', FF_GH_APP_DEPTH: '', FF_GH_APP_SESSION_FILE: '' };
      const p = spawn(process.execPath, [...process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), path.resolve('machine/ghApp.ts'), 'gh', ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      p.stderr.on('data', (b) => (err += b));
      p.on('close', (code) => resolve({ code, err }));
    });
  for (const args of [
    ['pr', 'merge', '1', '-R', REPO, '--merge', '--match-head-commit', H1],
    ['api', '-X', 'PUT', `repos/${REPO}/pulls/1/merge`],
  ]) {
    const r = await gh(...args);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /gh: not merged: .*#1 is held for a pair test/);
  }
  assert.equal(fs.existsSync(ran), false, 'gh never ran');
  s.mode = 'off';
  assert.equal((await gh('pr', 'merge', '1', '-R', REPO, '--merge')).code, 0);
  assert.match(fs.readFileSync(ran, 'utf8'), /pr merge 1/);
});
