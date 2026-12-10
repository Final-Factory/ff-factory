import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkShell, sandboxGuard, type ShellContext } from './guard.ts';
import { OWNER_ONLY_REPOS, githubAuthority, ownerOnlyRepoOf, ownerOnlyWhy, requestPeople } from './githubAuthority.ts';
import { BlockerWatch, type PrState } from './blockerWatch.ts';
import { agentsRoom, mergeOnGreenArm, ownPrs, putRequests, setupOnMachine, startedFor } from './orchestratorsTestKit.ts';

// w8934 (docs/github-authority.md): a worker one of whose people is a member changes nothing in FF Factory's repository.
const FF = 'https://github.com/Final-Factory/ff-factory.git';
const GAME = 'git@github.com:example-org/example-game.git';
const remotes = (dir: string) =>
  dir === '/w/ff' ? new Map([['origin', FF]]) : dir === '/w/game' ? new Map([['origin', GAME]]) : dir === '/w/both' ? new Map([['origin', GAME], ['ff', FF]]) : undefined;
const ctx = (cwd: string, ownerOnly?: string[]): ShellContext => ({ cwd, gameRepos: [GAME], remotes, branch: () => 'feature', ...(ownerOnly ? { ownerOnly } : {}) });
const member = (cwd: string) => ctx(cwd, OWNER_ONLY_REPOS);
const refused = (cmd: string, c: ShellContext) => checkShell(cmd, c);

test('githubAuthority: every person an owner at the hub; none counts as the payer; a cell never', () => {
  const roles: Record<string, 'owner' | 'member'> = { ben: 'owner', loth: 'owner', juggler: 'member' };
  const roleOf = (u: string) => roles[u];
  assert.equal(githubAuthority({ people: ['Ben'], payer: 'ben', roleOf }), true);
  assert.equal(githubAuthority({ people: ['ben', 'loth', undefined], payer: 'ben', roleOf }), true);
  assert.equal(githubAuthority({ people: ['ben', 'juggler'], payer: 'ben', roleOf }), false, 'a member joined: no');
  assert.equal(githubAuthority({ people: ['stranger'], payer: 'ben', roleOf }), false, 'no login: no');
  assert.equal(githubAuthority({ people: [], payer: 'ben', roleOf }), true, "FF Factory's own work runs for the payer");
  assert.equal(githubAuthority({ people: [], payer: 'juggler', roleOf }), false);
  assert.equal(githubAuthority({ cellMode: true, people: ['ben'], payer: 'ben', roleOf }), false, 'a cell: never');
});

test('git push: refused to FF Factory for a member-driven worker, by remote name, URL, bare push and unknown folder', () => {
  for (const [cmd, cwd] of [
    ['git push origin HEAD:refs/heads/w1-x', '/w/ff'],
    ['git push', '/w/ff'],
    ['git push -u origin feature', '/w/ff'],
    ['git push origin --delete old', '/w/ff'],
    ['git push https://github.com/Final-Factory/ff-factory.git HEAD:x', '/w/game'],
    ['git push git@github.com:Final-Factory/ff-factory x', '/w/game'],
    ['git -C /w/ff push origin x', '/w/game'],
    ['cd /w/ff && git push origin x', '/w/game'],
    ['git push', '/w/both'],
    ['git push origin x', '/w/nowhere'],
    ['git -c url.https://github.com/Final-Factory/ff-factory.pushInsteadOf=x push origin x', '/w/game'],
    ['GIT_CONFIG_COUNT=1 git push origin x', '/w/game'],
    ['git push --repo=ff x', '/w/game'],
  ] as const) {
    assert.match(refused(cmd, member(cwd)) ?? '', /w8934/, cmd);
  }
  // The game repo still takes a member's pushes; an owner's worker pushes FF Factory as before.
  assert.equal(refused('git push origin HEAD:refs/heads/w1-x', member('/w/game')), undefined);
  assert.equal(refused('git push origin x', member('/w/both')), undefined, 'the named remote is the game');
  assert.equal(refused('git push origin HEAD:refs/heads/w1-x', ctx('/w/ff')), undefined);
  assert.equal(refused('git push', ctx('/w/ff')), undefined);
});

test('gh: PR, repo, release and CI writes refused on FF Factory; reads and the game repo pass', () => {
  for (const [cmd, cwd] of [
    ['gh pr create --base main --title x --body-file b.md', '/w/ff'],
    ['gh pr merge 2113 --squash', '/w/ff'],
    ['gh pr create -R Final-Factory/ff-factory --base main', '/w/game'],
    ['GH_REPO=Final-Factory/ff-factory gh pr merge 5', '/w/game'],
    ['gh pr merge https://github.com/Final-Factory/ff-factory/pull/5 --squash', '/w/game'],
    ['gh pr review 5 --approve', '/w/ff'],
    ['gh workflow run deploy.yml -R final-factory/ff-factory', '/w/game'],
    ['gh release create v1 -R Final-Factory/ff-factory', '/w/game'],
    ['gh pr create --title x', '/w/nowhere'],
    ['gh api -X PUT repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['gh api repos/Final-Factory/ff-factory/contents/x.md -f message=m -f content=Y', '/w/game'],
    ['gh api -X POST repos/{owner}/{repo}/pulls -f head=x -f base=main', '/w/ff'],
    ["gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"X\"}) { clientMutationId } }'", '/w/ff'],
    ['ff-pr push --base main --title x --body-file b.md', '/w/ff'],
    ['ff-pr merge', '/w/ff'],
    ['cd /w/ff && ff-pr merge', '/w/game'],
    ['curl -X POST -H "Authorization: Bearer $GH_TOKEN" https://api.github.com/repos/Final-Factory/ff-factory/pulls', '/w/game'],
  ] as const) {
    assert.match(refused(cmd, member(cwd)) ?? '', /w8934/, cmd);
  }
  for (const [cmd, cwd] of [
    ['gh pr view 5', '/w/ff'],
    ['gh pr checks 5', '/w/ff'],
    ['gh api repos/Final-Factory/ff-factory/pulls/5', '/w/game'],
    ['gh pr create --base master --title x', '/w/game'],
    ['gh pr merge 9 -R example-org/example-game --squash', '/w/ff'],
    ['ff-pr status', '/w/ff'],
    ['ff-pr push --base master --title x --body-file b.md', '/w/game'],
  ] as const) {
    assert.equal(refused(cmd, member(cwd)), undefined, cmd);
  }
  assert.equal(refused('gh pr merge 2113 --squash', ctx('/w/ff')), undefined, "an owner's worker merges");
  assert.equal(refused('ff-pr merge', ctx('/w/ff')), undefined);
});

test('sandboxGuard passes ownerOnlyRepos to the shell check', async () => {
  const make = (ownerOnlyRepos?: string[]) =>
    sandboxGuard({ sandboxId: 'sb1', sandboxPath: '/w/game', protectedPaths: [], gameRepos: [GAME], remotes, ...(ownerOnlyRepos ? { ownerOnlyRepos } : {}) });
  const decide = async (g: ReturnType<typeof sandboxGuard>, command: string) => {
    const out = (await g({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: '/w/ff', session_id: 's', transcript_path: '', tool_use_id: 't' } as never, 't', { signal: new AbortController().signal })) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    return out.hookSpecificOutput?.permissionDecision ?? 'allow';
  };
  assert.equal(await decide(make(OWNER_ONLY_REPOS), 'git push origin HEAD:refs/heads/x'), 'deny');
  assert.equal(await decide(make(), 'git push origin HEAD:refs/heads/x'), 'allow');
});

test('ownerOnlyRepoOf and requestPeople', () => {
  assert.equal(ownerOnlyRepoOf('Final-Factory/ff-factory#2113'), 'github.com/final-factory/ff-factory');
  assert.equal(ownerOnlyRepoOf('ci:final-factory/FF-Factory#1'), 'github.com/final-factory/ff-factory');
  assert.equal(ownerOnlyRepoOf('https://github.com/Final-Factory/ff-factory/pull/7'), 'github.com/final-factory/ff-factory');
  assert.equal(ownerOnlyRepoOf('Final-Factory/FinalFactory#9'), undefined);
  assert.deepEqual(requestPeople({ requestedBy: { userId: 'ben' }, requesters: [{ userId: 'ben' }, { userId: 'juggler' }], runsFor: { userId: 'loth' } }, 'ben'), ['ben', 'ben', 'loth', 'ben', 'juggler']);
});

test('merge on green: FF Factory does not merge an owner-only PR for a request a member drives; the worker hears why', async (t) => {
  const PR = 'Final-Factory/ff-factory#5';
  const HEAD = 'abc1234def5678';
  for (const memberDrives of [true, false]) {
    const env = await setupOnMachine(t);
    const { store, agents, o } = env;
    agentsRoom(agents, ['pc']);
    putRequests(store, [{ id: 'w1' }]);
    mergeOnGreenArm(o, () => true);
    const merges: string[] = [];
    const own = ownPrs(HEAD);
    env.agents.prHealth = own;
    const watch = new BlockerWatch({
      store,
      orchestrators: o,
      prHealth: own,
      pr: async (ref: string): Promise<PrState> => ({ state: 'open', text: `PR ${ref} is open` }),
      ci: async () => ({ done: true, green: true, text: `CI on ${PR} finished: all 1 checks passed or skipped` }),
      merge: async (ref) => void merges.push(ref),
      ownerOnlyMerge: (_w, ref) => (memberDrives && ownerOnlyRepoOf(ref) ? ownerOnlyWhy(ownerOnlyRepoOf(ref)!, 'Merging a pull request of') : undefined),
    });
    const a = await startedFor(env, 'w1');
    await a.h.blocked_on!({ request: 'w1', prs: [`ci:${PR}`], head: HEAD, what: 'CI on #5', merge_on_green: 'TL;DR: merged.\n\nDONE: w1\nLearned: nothing new' });
    await watch.tick();
    if (memberDrives) {
      assert.deepEqual(merges, [], 'not merged');
      assert.notEqual(store.work.get('w1')!.status, 'blocked', 'the worker is resumed to hear why');
      assert.match(store.work.get('w1')!.log.join('\n'), /not merged: Merging a pull request of github.com\/final-factory\/ff-factory is refused/);
    } else assert.deepEqual(merges, [PR], "an owner's request merges as before");
  }
});
