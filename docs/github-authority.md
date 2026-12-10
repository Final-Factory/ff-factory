# Who changes FF Factory's own repository (w8934)

Ben asked for this on 2026-12-09 (w8934): "GitHub-side boundary so only hub owners' workers push to ff-factory". Before it,
any worker could push to Final-Factory/ff-factory, open a PR there or merge one, including a worker a member of a project
started with a raw session (POST /api/sessions) or through `portal_action`. Workers push with the machine's GitHub login
(an owner's) unless `machines.githubFromVault` is on, so whatever token a run holds can write there.

## The rule

A worker may change FF Factory's own repository (`OWNER_ONLY_REPOS` in [server/githubAuthority.ts](../server/githubAuthority.ts))
only when it runs at the hub, never in a project cell, and every person it acts for holds the owner role in Final Factory,
the hub's project. The portal's admin always counts as an owner. Those people are:

- the session's requester;
- the last person who messaged it;
- the person whose tokens it runs on;
- for every request it has in hand: its filer, its token person, whoever last acted on it (`runsFor`), and everyone whose
  request was merged into it.

With nobody at all, as in FF Factory's own investigations or the dispatcher's own work, the system payer counts.

When the rule says no, the portal adds `ownerOnlyRepos` to the worker's launch spec (`LaunchSpec.guard`), and the guard
(`checkShell` in [server/guard.ts](../server/guard.ts)) refuses each of these with a line that names w8934:

| Route | What is refused |
|---|---|
| `git push` | Any branch or delete to the repo. The target is read by remote name, by URL or from `git -C`/`cd`. A bare push counts if any push remote of the folder is the repo. A folder it cannot read counts too. Also refused: `-c url.*`/`remote.*`, `GIT_CONFIG_*`, `--config-env` and `--repo`, which move a push where `git remote -v` does not show. |
| `gh` | PR writes (create, merge, edit, close, reopen, ready, review), repo, release and workflow writes, run rerun/cancel/delete, secrets, variables and cache deletes. The repo is read from `-R`/`--repo`, `GH_REPO`, a PR's URL or the folder's remotes. |
| `gh api` | A write under `repos/<repo>/`, with `{owner}/{repo}` read from the folder. Also a GraphQL mutation run in such a clone, or one whose text names the repo. |
| `ff-pr push`, `ff-pr merge` | Run in a clone of the repo. ff-pr's git and gh run as child processes the guard does not see, so ff-pr itself is judged. |
| `curl`, `wget`, `Invoke-RestMethod`... | Calls naming `api.github.com/repos/<repo>`. |
| The merge on green (`blocked_on merge_on_green`) | FF Factory merges the PR itself, on the portal's token, so `BlockerWatch` asks `ownerOnlyMerge` first and the worker is resumed with the reason ([server/blockerWatch.ts](../server/blockerWatch.ts)). |

A worker whose process was started with the right, and whose people then change (a member joins its request, takes it
over, or messages it), restarts at its next turn boundary without the right (`accountMoveWhy` in
[server/agents.ts](../server/agents.ts)).

Reads stay open to everyone: `gh pr view`, `gh pr checks`, `ff-pr status`, `gh api` GETs, clones and fetches.

## What this does not stop

The guard is a seatbelt, not a security boundary (its own header says so). Here is what still gets past it until the
credential and GitHub sides below are done:

- **The credential.** A member's run holds an owner's GitHub token: the machine's gh login, or the vault token it was
  given. Code the worker runs (a node or python script, a build step, a test, a curl the guard does not recognise) can use
  that token directly. The real fix is a token that cannot write the repo: an organisation GitHub App installation token
  minted without ff-factory, or each member's own token. Both need Ben's decision and a secret (asked on w8934's card).
- **GitHub's own rules.** `main` has no branch protection and no ruleset (read 2026-12-09:
  `repos/Final-Factory/ff-factory/rulesets` is empty and `branches/main/protection` is 404). A ruleset requiring a PR and
  blocking force pushes and deletion is an owner's act on GitHub (asked on the same card).
- **A GraphQL mutation by node id alone**, run outside a clone of the repo, is not read.
- **One OS user per machine.** A worker can read another worker's environment or files on the same machine.
- **A portal restart** forgets which live processes were started with the right, so a member who joins after a portal
  restart is caught at the worker's next launch, not at its next turn.
- **An older daemon** ignores `ownerOnlyRepos` until the automatic update after a deploy.
- **Other repos of ours.** Final-Factory/final-factory-agents and ffbox are not in `OWNER_ONLY_REPOS`. Adding them is one
  line.

## Tests

[server/githubAuthority.test.ts](../server/githubAuthority.test.ts) covers:

- the authority rule (an owner, a member joining, no login, the payer, a cell);
- every refused route above, for a member-driven worker;
- the routes that stay open: an owner's worker, the game repo and reads;
- that `sandboxGuard` passes the field into the shell check;
- that a merge on green of an ff-factory PR is not made for a member's request but is for an owner's.
