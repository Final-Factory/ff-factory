import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OPS_GITHUB_LIMITS, jqProblem, opsGithub, readPath, type OpsGithubAsk, type OpsGithubJob } from './opsGithub.ts';
import { GithubTokens } from './githubTokens.ts';
import { useFakeVault, fakeToken } from './testVault.ts';
import type { RunResult } from './proc.ts';

const LOTH_JOB: OpsGithubJob = { person: { userId: 'lothsahn', displayName: 'Lothsahn' }, readOnly: false };
const SHA = 'a'.repeat(39) + '1';
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });

/** A gh that answers by its arguments, and what it was asked, for whom. */
function fake(answer: (args: string[]) => RunResult, o: { owner?: boolean; token?: string } = {}) {
  const calls: { person: string; args: string[] }[] = [];
  const logged: string[] = [];
  const st = { now: 1_000 };
  const call = (ask: OpsGithubAsk, job = LOTH_JOB) =>
    opsGithub(ask, job, {
      runner: (person, _what, used) => async (cmd, args) => {
        assert.equal(cmd, 'gh');
        if (o.token) used(o.token);
        calls.push({ person, args });
        return answer(args);
      },
      mayChangeOwnerOnly: () => o.owner ?? true,
      now: () => st.now,
      log: (l) => logged.push(l),
    });
  return { call, calls, logged, st };
}

test('w11641: a read is one GET, on the token of the job\'s person', async () => {
  const f = fake(() => ok('open\n'));
  assert.equal(await f.call({ action: 'read', path: '/repos/Final-Factory/ffu/pulls/12', jq: '.state' }), 'open');
  assert.equal(await f.call({ action: 'read', path: 'repos/Final-Factory/ffu/contents/README.md?ref=main', as: 'raw', paginate: true }, { person: { userId: 'ben', displayName: 'Ben' }, readOnly: true }), 'open');
  assert.deepEqual(f.calls, [
    { person: 'lothsahn', args: ['api', '--method', 'GET', 'repos/Final-Factory/ffu/pulls/12', '--jq=.state'] },
    { person: 'ben', args: ['api', '--method', 'GET', 'repos/Final-Factory/ffu/contents/README.md?ref=main', '-H', 'Accept: application/vnd.github.raw', '--paginate'] },
  ]);
});

test('w11641: the reads its jobs were measured to need pass, spelled for gh', () => {
  for (const p of [
    'rate_limit',
    'repos/Final-Factory/ffu',
    'repos/final-factory/FinalFactory/git/trees/master?recursive=1',
    'repos/Final-Factory/ffu/git/matching-refs/heads/probe/',
    'repos/Final-Factory/ffu/git/ref/heads/main',
    'repos/Final-Factory/ffu/branches/w1-x',
    'repos/Final-Factory/ffu/compare/main...w1-x',
    'repos/Final-Factory/ffu/pulls/3/files?per_page=100',
    'repos/Final-Factory/ffu/activity?ref=refs/heads/main',
    'repos/Final-Factory/ffu/actions/runs?head_sha=abc',
    'repos/Final-Factory/ffu/actions/runs/12/jobs',
    'repos/Final-Factory/ffu/actions/jobs/12/logs',
    'repos/Final-Factory/ffu/actions/runners',
    'orgs/Final-Factory/actions/runners?per_page=100',
    'orgs/Final-Factory/repos',
  ]) assert.equal(readPath(p), p.replace(/\/$/, ''), p);
  assert.equal(readPath('repos/Final-Factory/ffu/pulls?head=Final-Factory:branch-x'), 'repos/Final-Factory/ffu/pulls?head=Final-Factory%3Abranch-x');
  assert.equal(readPath('search/issues?q=repo:Final-Factory/ffu is:pr is:open'), 'search/issues?q=repo%3AFinal-Factory/ffu%20is%3Apr%20is%3Aopen');
});

test('w11641: what is not one of those reads is refused before any call', async () => {
  const f = fake(() => ok());
  const refused: [OpsGithubAsk, RegExp][] = [
    [{ action: 'read' }, /a REST path/],
    [{ action: 'read', path: 'user' }, /not one of this tool's reads/],
    [{ action: 'read', path: 'graphql' }, /not one of this tool's reads/],
    [{ action: 'read', path: '--hostname=evil.example' }, /write it out/],
    [{ action: 'read', path: 'https://evil.example/repos/Final-Factory/ffu' }, /no empty/],
    [{ action: 'read', path: 'repos/torvalds/linux' }, /only Final-Factory's/],
    [{ action: 'read', path: 'repos/Final-Factory/../../user' }, /no empty, "\."/],
    [{ action: 'read', path: 'repos/Final-Factory/ffu/contents/%2e%2e/%2e%2e/hooks' }, /no empty, "\."/],
    [{ action: 'read', path: 'repos/Final-Factory/ffu/contents/%252e%252e/x' }, /encoded twice/],
    [{ action: 'read', path: 'repos/{owner}/{repo}' }, /write it out/],
    [{ action: 'read', path: 'repos/Final-Factory/ffu/actions/runners/registration-token' }, /runner_adopt/],
    [{ action: 'read', path: 'repos/Final-Factory/ffu/actions/secrets' }, /not one of/],
    [{ action: 'read', path: 'repos/Final-Factory/ffu/hooks' }, /not one of/],
    [{ action: 'read', path: 'orgs/Final-Factory/members' }, /not one of/],
    [{ action: 'read', path: 'search/code?q=password' }, /names its scope/],
    [{ action: 'read', path: 'search/code?q=-repo:Final-Factory/ffu x' }, /names its scope/],
    [{ action: 'read', path: 'search/issues?q=repo:Final-Factory/ffu repo:other/x' }, /names its scope/],
    [{ action: 'read', path: 'search/issues?q=repo:Final-Factory/ffu OR x' }, /names its scope/],
    [{ action: 'read', path: 'search/issues?q=repo:Final-Factory/ffu&q=x' }, /names its scope/],
    [{ action: 'read', path: 'rate_limit', jq: 'env.GH_TOKEN' }, /no env/],
    [{ action: 'read', path: 'rate_limit', jq: '$ENV|tostring|@base64' }, /no env/],
    [{ action: 'read', path: 'rate_limit', jq: '"\\(env)"' }, /no env/],
    [{ action: 'read', path: 'rate_limit', jq: '.x', as: 'raw' }, /jq reads json/],
    [{ action: 'read', path: 'rate_limit', branch: 'x' }, /delete_branch's/],
    [{ action: 'delete_branch', repo: 'Final-Factory/ffu', branch: 'w1-x', jq: '.' }, /repo, branch and expect_sha only/],
  ];
  for (const [ask, why] of refused) await assert.rejects(f.call(ask), why, JSON.stringify(ask));
  assert.equal(f.calls.length, 0);
  assert.equal(jqProblem('.[] | [.number, .environment] | @tsv'), undefined);
});

test('w11641: a long answer comes in pages that cost no second call; match keeps the lines; a failure is GitHub\'s own words', async () => {
  const long = Array.from({ length: 5_000 }, (_, i) => `line ${i}`).join('\n');
  const f = fake(() => ok(long));
  const ask: OpsGithubAsk = { action: 'read', path: 'repos/Final-Factory/ffu/pulls/9', as: 'diff' };
  const first = await f.call(ask);
  assert.match(first, new RegExp(`\\[characters 0 to ${OPS_GITHUB_LIMITS.pageChars} of ${long.length}: the same call with offset ${OPS_GITHUB_LIMITS.pageChars} `));
  const second = await f.call({ ...ask, offset: OPS_GITHUB_LIMITS.pageChars });
  assert.ok(second.startsWith(long.slice(OPS_GITHUB_LIMITS.pageChars, OPS_GITHUB_LIMITS.pageChars + 50)));
  assert.equal(f.calls.length, 1);
  // Another person's job never gets the kept answer, and an old one is asked again.
  await f.call({ ...ask, offset: 10 }, { person: { userId: 'ben', displayName: 'Ben' }, readOnly: false });
  assert.equal(f.calls.length, 2);
  f.st.now += OPS_GITHUB_LIMITS.keepMs + 1;
  await f.call({ ...ask, offset: 10 }, { person: { userId: 'ben', displayName: 'Ben' }, readOnly: false });
  assert.equal(f.calls.length, 3);
  assert.equal(await f.call({ ...ask, match: 'LINE 4999' }), '1 of 5000 lines hold "LINE 4999".\nline 4999');
  const bad = fake(() => ({ code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }));
  await assert.rejects(bad.call(ask), /GitHub: gh: Not Found \(HTTP 404\)/);
});

test('w11641: no token is shown, in an answer or an error', async () => {
  const token = `ghp_${'A1b2C3d4E5'.repeat(4).slice(0, 36)}`;
  const text = `x ${token} https://raw.githubusercontent.com/o/r/main/f?token=ABCDEFSECRET y`;
  assert.doesNotMatch(await fake(() => ok(text)).call({ action: 'read', path: 'rate_limit' }), new RegExp(`${token}|ABCDEFSECRET`));
  await assert.rejects(fake(() => ({ code: 1, stdout: '', stderr: text })).call({ action: 'read', path: 'rate_limit' }), (e: Error) => !e.message.includes(token) && !e.message.includes('ABCDEFSECRET'));
});

test('w11641: a branch delete reads the commit, deletes, and answers and logs it', async () => {
  const f = fake((a) => ok(a.includes('GET') ? `${SHA}\n` : ''));
  assert.match(await f.call({ action: 'delete_branch', repo: 'Final-Factory/FinalFactory', branch: 'refs/heads/probe/w6195-m5-1', expect_sha: SHA.slice(0, 9) }), new RegExp(`^Deleted the branch probe/w6195-m5-1 of Final-Factory/FinalFactory\\. It was at ${SHA}`));
  assert.deepEqual(f.calls.map((c) => c.args), [
    ['api', '--method', 'GET', 'repos/Final-Factory/FinalFactory/git/ref/heads/probe/w6195-m5-1', '--jq=.object.sha'],
    ['api', '--method', 'DELETE', 'repos/Final-Factory/FinalFactory/git/refs/heads/probe/w6195-m5-1'],
  ]);
  assert.match(f.logged.join('\n'), /deleted the branch probe\/w6195-m5-1 .* for lothsahn's job/);
});

test('w11641: a delete is refused for a protected branch, a moved one, a read-only job, another owner, or FF Factory without the grant', async () => {
  const f = fake((a) => ok(a.includes('GET') ? SHA : ''), { owner: false });
  const del = (o: Partial<OpsGithubAsk>, job = LOTH_JOB) => f.call({ action: 'delete_branch', repo: 'Final-Factory/ffu', branch: 'w1-x', ...o }, job);
  for (const branch of ['main', 'refs/heads/master', 'pre-1.0', 'release/0.50.1', 'hotfix/x', 'backup/x', 'refs/tags/v1', 'HEAD', '', 'w1-*', '../x']) await assert.rejects(del({ branch }), /refused/, branch);
  await assert.rejects(del({ repo: 'torvalds/linux' }), /only Final-Factory's/);
  await assert.rejects(del({ repo: 'Final-Factory/..' }), /OWNER\/NAME/);
  await assert.rejects(del({ expect_sha: 'main' }), /hex digits/);
  await assert.rejects(del({}, { ...LOTH_JOB, readOnly: true }), /read-only diagnosis job/);
  await assert.rejects(del({ repo: 'Final-Factory/FF-Factory' }), /no portal grant/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(del({ expect_sha: 'bbbbbbb' }), /it has moved\. Nothing was deleted/);
  assert.ok(f.calls.every((c) => c.args.includes('GET')));
  const gone = fake(() => ({ code: 1, stdout: '{"message":"Not Found"}', stderr: 'gh: Not Found (HTTP 404)' }));
  await assert.rejects(gone.call({ action: 'delete_branch', repo: 'Final-Factory/ffu', branch: 'w1-x' }), /has no branch w1-x/);
  assert.equal(gone.calls.length, 1);
});

test('w11641: every answer, page, GitHub error and delete says whose token was used', async () => {
  const token = "vault-lothsahn-github …abcd (lothsahn's)";
  const said = `\n[asked GitHub on ${token}]`;
  const f = fake((a) => ok(a.includes('DELETE') ? '' : SHA), { token });
  const read: OpsGithubAsk = { action: 'read', path: 'repos/Final-Factory/ffu/pulls/77' };
  assert.equal(await f.call(read), SHA + said);
  assert.equal(await f.call({ ...read, offset: 39 }), `1${said}`);
  assert.equal(f.calls.length, 1, 'the next page costs no call and still names it');
  assert.ok((await f.call({ action: 'delete_branch', repo: 'Final-Factory/ffu', branch: 'w1-x' })).endsWith(said));
  assert.match(f.logged.join('\n'), /for lothsahn's job, on vault-lothsahn-github …abcd \(lothsahn's\)$/);
  const bad = fake(() => ({ code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }), { token });
  await assert.rejects(bad.call(read), (e: Error) => e.message.endsWith(said));
  await assert.rejects(bad.call({ action: 'delete_branch', repo: 'Final-Factory/ffu', branch: 'w1-x' }), (e: Error) => e.message.endsWith(said));
});
