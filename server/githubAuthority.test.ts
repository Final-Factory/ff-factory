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

test("a member's message to an owner's live worker: counted before it is delivered, so the process restarts without the right first", async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, sessions } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1', by: { userId: 'ben', displayName: 'Ben' } }]);
  const a = await startedFor(env, 'w1');
  const id = a.id;
  assert.equal(agents.sessionGithubAuthority(id), true, "an owner's worker");
  const handle = sessions.get(id);
  const move = (by?: string) => (sessions as unknown as { accountMove(s: unknown, by?: string): string | undefined }).accountMove({ ...handle, info: handle.info, live: true }, by);
  assert.doesNotMatch(move('ben') ?? '', /w8934/);
  assert.match(move('lothsahn') ?? '', /w8934/, "a member's message restarts it first");
  assert.match(move() ?? '', /w8934/, 'and it stays counted');
  assert.equal(agents.sessionGithubAuthority(id), false, 'the merge on green asks the same');
  // Mid-turn too: the message waits for the turn's end, and the restart comes before it.
  assert.match((sessions as unknown as { accountMove(s: unknown): string | undefined }).accountMove({ ...handle, info: { ...handle.info, status: 'running' }, live: true }) ?? '', /w8934/);
  // Second review: with background tasks running, and under a night hold, the restart is still owed, so the message waits.
  assert.match((sessions as unknown as { accountMove(s: unknown): string | undefined }).accountMove({ ...handle, info: { ...handle.info, backgroundTasks: 1 }, live: true }) ?? '', /w8934/);
  (agents as unknown as { nightHolds: () => boolean }).nightHolds = () => true;
  assert.match(move() ?? '', /w8934/, 'a night hold does not let the message through');
  // moveFor queues it without stopping the process while background tasks run (a stop would end them).
  let stops = 0;
  const why = (sessions as unknown as { moveFor(s: unknown, by?: string): string | undefined }).moveFor({ ...handle, info: { ...handle.info, backgroundTasks: 1 }, live: true, stop: () => void stops++ }, 'lothsahn');
  assert.match(why ?? '', /w8934/);
  assert.equal(stops, 0);
});

test('the second review (w8934): Monitor, branch and push config, hidden command words, plain repo arguments, gh aliases, gh api and curl forms, folders', async () => {
  const missed: string[] = [];
  const wrong: string[] = [];
  for (const [cmd, cwd] of [
    // A command word the check reads only anywhere in the segment, or not at all.
    ['timeout 600 gh pr merge 5 --squash', '/w/ff'],
    ['stdbuf -oL gh pr merge 5', '/w/ff'],
    ['find . -maxdepth 0 -exec gh pr merge 5 ;', '/w/ff'],
    ['git rebase --exec "git push origin HEAD:refs/heads/x" HEAD~1', '/w/ff'],
    ['git submodule foreach gh pr merge 5', '/w/ff'],
    ['echo 5 | xargs -I {} gh pr merge {} --squash', '/w/ff'],
    ['m=merge; gh pr $m 5', '/w/ff'],
    ['g=gh; $g pr merge 5', '/w/ff'],
    ['$(which gh) pr merge 5', '/w/ff'],
    ['p=push; git $p origin HEAD:refs/heads/x', '/w/ff'],
    ["$a = 'pr','merge','5'; gh @a", '/w/ff'],
    ["Start-Process gh -ArgumentList 'pr','merge','5'", '/w/ff'],
    ['X="a b" gh pr merge 5', '/w/ff'],
    // Branch and push config.
    ['git -c branch.feature.pushRemote=https://github.com/Final-Factory/ff-factory.git push', '/w/game'],
    ['git config push.default upstream', '/w/game'],
    ['git config branch.feature.remote https://github.com/Final-Factory/ff-factory.git', '/w/game'],
    ['export GIT_CONFIG_PARAMETERS="\'remote.origin.pushurl=https://github.com/Final-Factory/ff-factory.git\'"; git push origin feature', '/w/game'],
    ['printf "[remote]" >> .git/config', '/w/game'],
    ['git push https://140.82.112.4/Final-Factory/ff-factory.git feature', '/w/game'],
    ['git push https://github.com./Final-Factory/ff-factory.git feature', '/w/game'],
    ['git push https://github.com/Final-Factory/./ff-factory.git feature', '/w/game'],
    // A repo named as a plain word, and gh's other names for its writes.
    ['gh repo edit Final-Factory/ff-factory --default-branch x', '/w/game'],
    ['gh issue transfer 3 Final-Factory/ff-factory', '/w/game'],
    ['gh pr new --title x --body y', '/w/ff'],
    ['gh secret remove FOO', '/w/ff'],
    ['gh repo deploy-key add k.pub', '/w/ff'],
    ['gh codespace create -R Final-Factory/ff-factory', '/w/game'],
    // gh api and REST forms.
    ['gh api -iXPUT repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['gh api -X PUT repos/x/../Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['gh api -X PUT orgs/Final-Factory/actions/permissions/repositories/123', '/w/game'],
    ['gh api graphql -f query="$(cat m.graphql)"', '/w/game'],
    ['curl -sXPUT https://api.github.com/repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['curl -X PUT https://u:tok@api.github.com/repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['curl -X PUT https://api.github.com/x/../repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['curl -X PUT "https://api.github.com/repos/Final-Factory/$R/pulls/5/merge"', '/w/game'],
    ['curl -s https://api.github.com/repos/Final-Factory/ff-factory/pulls -H "X-HTTP-Method-Override: PUT"', '/w/game'],
    ['curl -K req.cfg', '/w/game'],
    ['xh put api.github.com/repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['Invoke-RestMethod -Met Put -Uri:https://api.github.com/repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    // Another folder.
    ['Push-Location /w/ff; gh pr merge 5', '/w/game'],
    ['env -C /w/ff gh pr merge 5', '/w/game'],
  ]) if (!refused(cmd, member(cwd))) missed.push(cmd);
  for (const [cmd, cwd] of [
    ['git remote add upstream https://github.com/example-org/example-game.git', '/w/game'],
    ['git config remote.origin.fetch "+refs/heads/*:refs/remotes/origin/*"', '/w/game'],
    ['git -c credential.helper= fetch origin', '/w/game'],
    ['git config remote.origin.url', '/w/game'],
    ['gh repo deploy-key list', '/w/ff'],
    ['gh repo set-default --view', '/w/ff'],
    ['gh repo sync', '/w/ff'],
    ['gh attestation verify a.tgz -R Final-Factory/ff-factory', '/w/ff'],
    ['curl -f https://api.github.com/repos/Final-Factory/ff-factory/actions/runs', '/w/ff'],
    ['curl -D - https://api.github.com/repos/Final-Factory/ff-factory/actions/runs', '/w/ff'],
    ['grep -rn "gh pr merge 5" docs', '/w/ff'],
    ['gh pr view 5 --json title,body', '/w/ff'],
  ]) if (refused(cmd, member(cwd))) wrong.push(cmd);
  assert.deepEqual(missed, [], 'refused');
  assert.deepEqual(wrong, [], 'stays open');
  // The Monitor tool's command and the file tools' targets are judged too.
  const g = sandboxGuard({ sandboxId: 'sb1', sandboxPath: '/w/ff', protectedPaths: [], gameRepos: [GAME], remotes, ownerOnlyRepos: OWNER_ONLY_REPOS });
  const decide = async (tool_name: string, tool_input: Record<string, unknown>) =>
    ((await g({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: '/w/ff', session_id: 's', transcript_path: '', tool_use_id: 't' } as never, 't', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } })
      .hookSpecificOutput?.permissionDecision ?? 'allow';
  assert.equal(await decide('Monitor', { command: 'gh pr merge 5 --squash' }), 'deny');
  assert.equal(await decide('Monitor', { command: 'gh pr checks 5' }), 'allow');
  assert.equal(await decide('Write', { file_path: '/w/game/.git/config', content: '' }), 'deny');
  assert.equal(await decide('Edit', { file_path: '/home/u/.config/gh/config.yml', old_string: 'a', new_string: 'b' }), 'deny');
});

test("the review's bypasses (w8934): wrappers, quoting, remote rewrites, gh flag forms, more gh writes, gh api forms, plumbing, curl writes", () => {
  const missed: string[] = [];
  const wrong: string[] = [];
  for (const [cmd, cwd] of [
    // A remote or URL rewrite, then a push (the push reads the remotes as they were).
    ['git remote add x https://github.com/Final-Factory/ff-factory.git && git push x HEAD:main', '/w/game'],
    ['git remote set-url origin https://github.com/Final-Factory/ff-factory.git; git push origin x', '/w/game'],
    ['git config remote.origin.pushurl https://github.com/Final-Factory/ff-factory.git', '/w/game'],
    ['git config --global url.https://github.com/Final-Factory/ff-factory.git.insteadOf https://github.com/example-org/example-game.git', '/w/game'],
    ['git config alias.p push', '/w/game'],
    ['git -c alias.p=push p origin x', '/w/game'],
    ['git push x HEAD:main', '/w/game'],
    ['git push $u HEAD:main', '/w/game'],
    ['git send-pack https://github.com/Final-Factory/ff-factory.git x', '/w/game'],
    ['git subtree push --prefix=a https://github.com/Final-Factory/ff-factory.git x', '/w/game'],
    ['git push --receive-pack=x origin x', '/w/game'],
    ['git push --recurse-submodules=on-demand origin x', '/w/game'],
    ['GIT_DIR=/w/ff/.git git push origin x', '/w/game'],
    // Quoting, wrappers, grouping.
    ["git p''ush origin x", '/w/ff'],
    ['command git push origin x', '/w/ff'],
    ['env gh pr merge 5', '/w/ff'],
    ['\\gh pr merge 5', '/w/ff'],
    ['g""h pr merge 5', '/w/ff'],
    ['(gh pr merge 5)', '/w/ff'],
    ['if true; then gh pr merge 5; fi', '/w/ff'],
    ['echo 5 | xargs gh pr merge', '/w/ff'],
    ['sh -c "gh pr merge 5"', '/w/ff'],
    ['bash -lc "git push origin x"', '/w/ff'],
    ['& gh pr merge 5', '/w/ff'],
    ['x=$(gh pr merge 5)', '/w/ff'],
    // gh's repo flag anywhere, GH_REPO exported earlier, an alias or extension.
    ['gh pr -R Final-Factory/ff-factory merge 5', '/w/game'],
    ['gh pr merge 5 -RFinal-Factory/ff-factory', '/w/game'],
    ['gh pr merge 5 -R=Final-Factory/ff-factory', '/w/game'],
    ['export GH_REPO=Final-Factory/ff-factory; gh pr merge 5', '/w/game'],
    ['gh alias set m "pr merge"', '/w/game'],
    ['gh extension install someone/gh-x', '/w/game'],
    // The writes the first pass missed.
    ['gh repo deploy-key add k.pub -R Final-Factory/ff-factory --allow-write', '/w/game'],
    ['gh pr update-branch 5', '/w/ff'],
    ['gh pr comment 5 --body x', '/w/ff'],
    ['gh issue create -R Final-Factory/ff-factory --title x --body y', '/w/game'],
    ['gh label create x', '/w/ff'],
    // gh api's other spellings.
    ['gh api -X=PUT repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['gh api -XPUT repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['gh api repos/Final-Factory/ff-factory/merges -fbase=main -fhead=x', '/w/game'],
    ['gh api repos/Final-Factory/ff-factory/git/refs -Fref=refs/heads/x -Fsha=abc', '/w/game'],
    ['gh api --input=b.json repos/Final-Factory/ff-factory/pulls', '/w/game'],
    ['gh api -X POST repos/:owner/:repo/pulls', '/w/ff'],
    ['gh api -X PATCH /repos/final-factory/FF-FACTORY/pulls/5', '/w/game'],
    ['gh api -X PUT repos/Final-Factory%2Fff-factory/pulls/5/merge', '/w/game'],
    ['gh api -X PUT repos/Final-Factory//ff-factory/pulls/5/merge', '/w/game'],
    ['gh api -X PUT repositories/123/pulls/5/merge', '/w/game'],
    ['gh api graphql -F query=@m.graphql', '/w/game'],
    ['gh api /graphql -f query="mutation { mergePullRequest(input:{pullRequestId:\\"X\\"}) { clientMutationId } }"', '/w/game'],
    // URL spellings of the repo.
    ['git push https://github.com:443/Final-Factory/ff-factory.git x', '/w/game'],
    ['git push https://www.github.com/Final-Factory/ff-factory x', '/w/game'],
    ['git push ssh://git@ssh.github.com:443/Final-Factory/ff-factory.git x', '/w/game'],
    // curl writes, any case, port or slashes; GraphQL and repositories/<id>.
    ['curl -XPUT https://API.github.com:443/repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['curl -d "{}" https://api.github.com//repos/Final-Factory/ff-factory/pulls', '/w/game'],
    ['curl --json "{}" https://api.github.com/graphql', '/w/game'],
    ['curl -X PUT https://api.github.com/repositories/123/pulls/5/merge', '/w/game'],
    ['Invoke-RestMethod -Method Put -Uri https://api.github.com/repos/Final-Factory/ff-factory/pulls/5/merge', '/w/game'],
    ['node ff-pr merge', '/w/ff'],
  ] as const) {
    if (!/w8934/.test(refused(cmd, member(cwd)) ?? '')) missed.push(cmd);
  }
  assert.deepEqual(missed, [], 'each of these is refused');
  // Still open for a member's worker: reads, the game repo, and a cd to the clone's own top.
  for (const [cmd, cwd] of [
    ['curl https://api.github.com/repos/Final-Factory/ff-factory/pulls/5', '/w/game'],
    ['curl -s -H "Accept: application/json" https://api.github.com/repos/Final-Factory/ff-factory/actions/runs', '/w/game'],
    ['gh api graphql -f query="query { viewer { login } }"', '/w/game'],
    ['gh api repos/Final-Factory/ff-factory/pulls -X GET', '/w/game'],
    ['cd "$(git rev-parse --show-toplevel)" && git push origin x', '/w/game'],
    ['git remote -v', '/w/ff'],
    ['git config --get remote.origin.url', '/w/ff'],
    ['git commit -m "gh pr merge 5; git push ff"', '/w/ff'],
    ['gh pr create --title x --body "run gh pr merge later"', '/w/game'],
    ['git fetch origin && git rebase origin/main', '/w/ff'],
    ['gh issue create --title x --body y', '/w/game'],
  ] as const) {
    const why = refused(cmd, member(cwd));
    if (why) wrong.push(`${cmd} => ${why.slice(0, 90)}`);
  }
  assert.deepEqual(wrong, [], 'none of these is refused');
  // An owner's worker is not read strictly.
  assert.equal(refused('git remote add x https://github.com/Final-Factory/ff-factory.git && git push x HEAD:feature', ctx('/w/game')), undefined);
  assert.equal(refused('gh pr -R Final-Factory/ff-factory merge 5', ctx('/w/game')), undefined);
});
