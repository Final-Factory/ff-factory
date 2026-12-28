# Who changes FF Factory's own repository (w8934)

Ben asked for this on 2026-12-09 (w8934): "GitHub-side boundary so only hub owners' workers push to ff-factory". Before it,
any worker could push to Final-Factory/ff-factory, open a PR there or merge one, including a worker a member of a project
started with a raw session (POST /api/sessions) or through `portal_action`. Workers push with the machine's GitHub login
(an owner's) unless `machines.githubFromVault` is on, so whatever token a run holds can write there.

## The rule

A worker may change FF Factory's own repository (`OWNER_ONLY_REPOS` in [server/githubAuthority.ts](../server/githubAuthority.ts))
only when it runs at the hub, never in a project cell, and every person it acts for holds the portal grant (w8945:
before it, the owner role in Final Factory, the hub's project; docs/multi-project.md §8.1 H2 and H3). The portal's admin always
counts as an owner. Those people are:

- the session's requester;
- the last person who messaged it;
- the person whose tokens it runs on;
- for every request it has in hand: its filer, its token person, whoever last acted on it (`runsFor`), and everyone whose
  request was merged into it.

With nobody at all, as in FF Factory's own investigations or the dispatcher's own work, the system payer counts.

When the rule says no, the portal adds `ownerOnlyRepos` to the worker's launch spec (`LaunchSpec.guard`), and the guard
(`checkShell` in [server/guard.ts](../server/guard.ts)) refuses these spellings with a line that names w8934. It reads
commands, not what they do, so it is a seatbelt: the boundary is the credential and GitHub's rules (below).

| Route | What is refused |
|---|---|
| `git push` | Any branch or delete to the repo. The target is read by remote name, by URL (any port, `www.`, `ssh.github.com`, doubled slashes) or from `git -C`/`cd`. A bare push counts if any push remote of the folder is the repo. A URL on any host (an IP address) whose owner and name are the repo's, a folder it cannot read, a remote name the folder does not have and a remote in a variable count too. Also refused with a push: `-c`/`--config-env` of `url.*`, `remote.*`, `branch.*`, `push.*`, `credential.*`, `include*`, `core.sshCommand`/`hooksPath`/`gitProxy`; `GIT_CONFIG_*`, `GIT_SSH*`, `GIT_DIR` and the like set or exported earlier in the command; `--git-dir`, `--repo`, `--receive-pack`, `--exec`, `--recurse-submodules`, `--mirror`, `--all`, `--tags`. `-c alias.*` always. |
| Where a push goes | `git remote add`/`set-url` to the repo or to a URL in a variable (other URLs pass). Writing `git config` of a remote's URL, a URL rewrite, an alias, an include, a branch's remote or merge, `push.*`, a hook path or a credential (reading them, and a remote's `fetch`, stay open), and `git config --edit`. Writing `.git/config`, `.git/hooks/`, `~/.gitconfig`, git's or gh's config files or `.git-credentials` by a redirect, `tee`, `Set-Content`, or the Write and Edit tools. They would move a later push where this check does not look. |
| Git plumbing | `git send-pack`, `git http-push`, and `git subtree push` to the repo. |
| `gh` | PR writes (create, merge, edit, close, reopen, ready, review, comment, update-branch, lock), repo writes (deploy keys included), issues, labels, releases, workflows, runs, secrets, variables and caches. gh's other names for them (`pr new`, `issue new`, `release new`, `secret remove`, `variable remove`), `pr revert`, `release delete-asset`, deploy key and autolink writes, `repo set-default` (except `--view`), `codespace create` and `agent-task create` there. The repo is read from `-R`/`--repo` wherever it stands (`-RX`, `-R=X`), a repo written as a word (`gh repo edit OWNER/REPO`, `gh issue transfer 3 OWNER/REPO`), `GH_REPO` (set in the same command or exported earlier), a PR's URL, or the folder's remotes. `gh alias set` and `gh extension install` are refused outright: they make a command this check cannot read. A local `gh repo sync` passes. |
| `gh api` | A write under `repos/<repo>/` (`{owner}`/`:owner` read from the folder; `%2F` and `//` read as written), by `-X`/`--method` in any spelling (`-iXPUT` too) or by a body (`-f`, `-F`, `--input`); `.` and `..` segments are resolved first. Any write to a path with `repositories/<id>` in it. Any GraphQL mutation, and any GraphQL query from a file, a variable or a command: a mutation names its target by node id, which this check cannot read. Written-out GraphQL queries stay open. |
| `ff-pr push`, `ff-pr merge` | Run in a clone of the repo, also as `node ff-pr` and the like. ff-pr's git and gh run as child processes the guard does not see, so ff-pr itself is judged. |
| `curl`, `wget`, `httpie`, `xh`, `curlie`, `Invoke-RestMethod`... | A write (a method other than GET, a body, or an `X-HTTP-Method-Override` header) to `api.github.com/repos/<repo>` in any case, port, slashes, user info, trailing dot or `..`, to `repositories/<id>`, to `/graphql`, or to a repo or URL in a variable. curl's short flags are read case-sensitively and in clusters (`-sXPUT`, `-sd`); PowerShell's parameters by any prefix (`-Met`) and `-Uri:`. `curl -K` (a config file) is refused. GETs pass. |
| The Monitor tool | Its command runs in a shell, so it is judged like a Bash command. |
| The merge on green (`blocked_on merge_on_green`) | FF Factory merges the PR itself, on the portal's token, so `BlockerWatch` asks `ownerOnlyMerge` first and the worker is resumed with the reason ([server/blockerWatch.ts](../server/blockerWatch.ts)). It asks both about the request's people and about every session on the request, including everyone who has messaged that session. |

For these workers the guard reads each command twice. First as written, then with quotes, backslashes, `$(...)`, backticks,
parentheses and brace groups taken out, and with wrappers read past (`command`, `env`, `xargs`, `sh -c`, `pwsh -Command`,
`if ... then`, `&`). So `g""h`, `\gh`, `(gh ...)` and `sh -c "gh ..."` read as `gh`. In that second reading every `git`,
`gh`, `ff-pr` and HTTP tool word of a command is judged wherever it stands, so `timeout 9 gh ...`, `find -exec gh ...`,
`git rebase -x "git push ..."`, `git submodule foreach ...` and `Start-Process gh -ArgumentList ...` are read too, except
after a command that only prints or searches text (`echo`, `grep`...). A command word or a gh or git subcommand it cannot
read (`$g pr merge`, `gh pr $m`, `$(which gh) pr merge`, `gh @a`) is refused when a push, merge or gh write word follows.
Text arguments (a PR body, a commit message) are blanked first, so the words in them stay data (`ownerOnlyStrict` in
[server/guard.ts](../server/guard.ts)). `env -C`, `Push-Location` and `Set-Location -Path` move the folder it reads.

**PowerShell commands are read by PowerShell's rules** (w11588, [server/powershellPaths.ts](../server/powershellPaths.ts)).
The guard knows which tool runs the command. For the PowerShell tool a backslash is a plain character, so
`cd V:\ffw\...\ffu; ff-pr merge 3675` reads as that folder; the backtick is the escape; and `$env:NAME` is the session's own
value, as the command leaves it (`$env:TEMP = ...` earlier in the command counts). A command it is not sure how to read
keeps its paths as written, which stays refused. `$env:GH_REPO` and `$env:GIT_*` set in the command count as they do in
Bash, except that one literal `$env:GH_REPO = 'owner/repo'` is read as that repository.
A Gemini worker's shell calls are all named Bash, but on Windows its shell is PowerShell, so there they are read by these
rules too (w11676, `agyShell` in [server/agyQuery.ts](../server/agyQuery.ts)). Its call can carry the command under more
than one name, a folder, and an MCP tool's name beside them: the call is judged as each (`callReadings`, w11681), and one
refusal refuses it. A live call has `CommandLine`, `WaitMsBeforeAsync` and `toolSummary` (transcripts, 2026-12-21 to 27);
the worker host's log names the fields of one that has more than one reading.

**A folder git could not answer about stays refused, and the refusal says why** (w11676, `readRemotes`). Git that runs out
of time (a busy computer) is asked once more with a longer limit; then the worker is told to run the same command again
in a minute. Any other failure is quoted. Only git's own "not a git repository", or a folder that does not exist, reads as "not a git repo".

**The line that enters an ffu slot is read** (w11598, [server/ffuSlotLine.ts](../server/ffuSlotLine.ts)), for Bash and the
Monitor tool: `eval "$(ffu-slot where)"; cd "${FFU_DIR:?no ffu slot}" || exit 1; git push origin HEAD`, or the same with
`ffu-slot take ...`. The guard does not run `ffu-slot`. It judges the command once for each slot the line may name (`where`:
the slots this session holds; `take`: every slot on the machine) and once for a line that failed, which leaves the shell in
its old folder; a refusal in any of them refuses the command. `${FFU_DIR:?}` ends the command when it is empty, so what
follows it is not judged in the old folder. That is why `eval "$(ffu-slot where)" && git push` without the `cd` is refused
from a folder that is not a repository. A command that changes FFU_DIR, PATH or an `FF_*` variable, sources a file, or puts
the line in a subshell, a pipeline, a function or an `if`, is judged as written, which refuses it. `${NAME:?text}` of any other
variable is read as `${NAME}`.

**A `gh api` path with a variable** passes for a read when the owner and the repository are written out and only a later part
is a variable: `gh api "repos/Final-Factory/ffu/contents/$f?ref=<sha>"`. In Bash the path must be in double quotes (an
unquoted value can split into more arguments, such as `-X PUT`). A variable or `$(...)` in the owner or repository, or a
value with `..` shown in the same command, is refused.

The plain form that always reads: `cd` into the clone, then `ff-pr merge <n>`. The refusals say so.

### When the people change

A worker whose process was started with the right restarts without it before its next turn when its people change: a
member joins its request, takes it over, or messages it (`accountMoveWhy` in [server/agents.ts](../server/agents.ts)).
A member's message is counted when it is sent (`SessionManager.moveFor`'s `by`), before it reaches the process. Mid-turn,
with background tasks running, or under a night hold, the message waits (the process is not stopped under its background
tasks), and the restart comes before it is delivered. The portal remembers everyone who has
messaged a session, so the right does not come back when an owner writes next.

Reads stay open to everyone: `gh pr view`, `gh pr checks`, `ff-pr status`, `gh api` GETs, clones and fetches.

## Safe forms that pass (w11653)

Final Factory's workers had safe commands refused because the guard could not read a value, or could not tell a safe case from
an unsafe one. These forms pass. Each is judged as the shell will run it, and the refusal beside it names the form to use.

| Case | Form that passes | Stays refused |
| --- | --- | --- |
| `gh api`, `gh pr edit` with a variable (`server/shellLiterals.ts`) | Bash: `H='Accept: <type>'; gh api -H "$H" "repos/<owner>/<repo>/<path>"`, `R=<owner>/<repo>; gh pr edit <n> -R "$R" --body-file <file>`: plain assignments and simple commands only (`cd`, `echo`, `cat`, `git`, `gh`, ...) from the command's start to the call, and a value that is one plain word or an `Accept` or API-version header. A `gh api` read may stand alone in a subshell, also in the background: `(gh api "repos/$R/<path>") &` (w11666) | a subshell with anything else in it, or with a write; everything after the first thing outside that grammar (`$(...)`, a backslash, `#`, `if`, `printf`, `eval`, `&`); any other value; any PowerShell variable; a value that names this repository |
| `ff-pr push` in an FFU slot (`server/ffuSlotLine.ts`) | `eval "$(ffu-slot where)"; cd "$FFU_DIR" && ff-pr push`, also as `eval ... && ff-pr push` or with `git push origin HEAD`, from a folder in no git repository, with nothing else in the command | `$FFU_DIR` with no such line in the same command; a command that could end in another repository if the line fails |
| Ending your own process (`machine/leftovers.ts`) | `ff-leftovers end <pid>` | a pid the session did not start (nothing is ended then); kills by name or by hand, as before |
| Searching for a kill word beside a word like `node` or `unity` (`server/killWords.ts`, w11784) | `grep -nE "spawn\|kill" machine/unitySlots.ts`, also `egrep`, `fgrep`, `rg`, `git grep` and PowerShell's `Select-String`, alone or piped into `head`, `tail`, `cut`, `sort`, `uniq`, `wc`, `cat`, `sed -n '1,40p'` or another search | piped into anything else (`bash`, `xargs`, `while read`), written to a file, `rg --pre`, `git grep -O` |
| Asking whether a process runs (Bash, w11784) | `kill -0 <pid>`, `kill -0 "$P"`; `$P` without quotes when the command itself set it (`P=$!` or a number) | another signal; PowerShell, where `kill` is `Stop-Process` |
| Ending a job the same command started (Bash, w11784) | `timeout -s TERM <seconds> <command>`; `<command> & P=$!; <checks>; kill $P` (or `kill $!`, `kill %1`, with a signal too); `pkill -P $$ [name]`, the shell's own children. The job starts outside any `if` or loop, and `P` is set once, right after it | a kill in `( )` or in the background, with a `&` after it, or by process id after a `wait`: it can run after the job ended, when the id may be another program's; any other pid; a kill inside `$(...)`, `bash -c`, `eval`, `trap`, `xargs`. A command that holds `$(...)`, a backtick, a heredoc or a comment anywhere is not read, so its kill words are refused as before |
| Deleting your own rescue branch (`rescueKept` in `server/guard.ts`) | `git fetch origin`, a command of its own (the proof is read before a command runs); then `git push origin --delete refs/heads/rescue/<name with your session id>`, the whole command (`cd <full path> &&` or `git -C <full path>` may name the clone; a full path has forward slashes, no space and no `..`, and on Windows starts at the drive, `F:/...`) | unless the remote, read at that moment, has its commits on another branch that is not itself a safety copy; another session's; `backup/`; `gh api -X DELETE`; squashed or cherry-picked work (the commits are not on a branch); an `origin` with a second or a different push address |
| Work left in an FFU slot you released (`server/ffuSlotGitGuard.ts`, `machine/ffuSlotHooks`) | `git -C <slot> format-patch --stdout <base>..<sha> > <file>`; `git -C <slot> push origin <full sha>:refs/heads/rescue/ffu-slot/<name>-<session>` as the whole command (or after `cd <slot> &&`) while no session holds the slot | the push while a session holds it, any other write, `--force`, `--no-verify`, a rescue branch that already stands |

**Counting refusals.** `sandboxGuard` logs `w11653 guard refusal [<kind>] session <id>`, never the command, which may hold a
secret. The line reaches that computer's `daemon.log` and the portal's journal (the `junctionRm` signal,
`SIGNAL_LINE_PREFIXES` in `server/junctionRmWarn.ts`, w11672). Kinds: `gh-api-variable`, `pr-edit-variable`, `ffu-dir`, `process-end`, `rescue-delete`, `released-slot`,
`daemon-read`. A Mac's `ps` is refused by the fence, not the guard, so it is not counted
([worker-fence.md](worker-fence.md#setuid-programs-ps-top-w5397)).

## How a command is read (w11665)

The guard reads one command several ways and refuses when any reading does, so a new reading adds refusals and takes
none away. One thing passes that did not: a quoted folder with a space, once refused as unreadable, is now read and judged by its repository.
The process-end rule has a reader of its own (`server/killWords.ts`, w11784), which only takes that rule's refusal away, for the
forms in the table above; a command it cannot read in full keeps the refusal.

- **As written, and with its continued lines joined** (a trailing backslash, a backtick in PowerShell).
- **Word by word** (`server/shellSteps.ts`): the simple commands the shell would run, each with its real words. A quoted folder
  with a space is one word, a heredoc's body and a quoted title are text, `bash -c` and `$(...)` are commands of their own.
  Text that does not parse is judged by the older readings alone.
- **With what it starts** (w11681, `startedSteps`), judged beside the two above: the program of `Start-Process`, `Start-Job`,
  `pwsh -WorkingDirectory` or cmd's `start /d`, in the folder it is told to run in, and what PowerShell assigns or returns
  (`$x = cd <folder>` moves the folder). A folder that cannot be read refuses a write in it, and starts more than 12 deep are refused.
- **Back in an earlier folder, and text fed to a shell** (w11721), in that same reading. `popd`, `Pop-Location` and `cd -` go
  back to the folder the shell would go back to, and a write there is judged by that folder; when the way back cannot be
  followed, the folder counts as unreadable. Text a command prints into a shell that reads its commands from its input
  (`bash`, `pwsh`, also with `-WorkingDirectory`) is judged as commands of that shell. Text piped to any other program stays
  text, and so does what the guard cannot see: a file's content or a download.
  Text is judged up to the part that cannot be parsed, and a command that builds more than a million characters of it is
  refused. The readings from before it are still judged too, so it only adds refusals: a write after a visit to the
  owner-only repository can still be refused, so start the write with its own `cd`.

What follows from it:

| Case | Passes | Refused |
| --- | --- | --- |
| `gh api` | judged by its own endpoint, `..` resolved, whatever a header, a title or a body mentions | a method-override header counts as a write |
| A variable outside quotes, or a whole extra word, beside `-R` in a `gh` write | as a flag's value or the pull request's number (`gh pr merge $N -R <repo> --match-head-commit $SHA`) | anywhere else, where it could add a second `-R`: write the flag out. Files to upload to a release and the numbers of `gh issue edit` may be quoted variables |
| A push whose branches come from its input (`xargs`, `parallel`, a deletion inside `ForEach-Object`) | reading commands fed the same way | the push: name the branches |
| `pushd` / `popd`, `Push-Location` / `Pop-Location` | between repositories you may write to, and reads anywhere | a write after returning to the owner-only repository or to a folder that cannot be read. The word-by-word reading knows no way back, so a write after a visit to the owner-only repository is refused as before: make it a call of its own |
| `echo` piped on | into a program that is no shell (`tee`, `grep`, `python3`), or into a shell that is given a script file | into a shell, when the text is a command that is refused when typed |
| `ff-leftovers end` | your own session, `ff-leftovers list` for any | with another session's `FF_SESSION_ID` |
| More than 100 folders, remotes or pull requests to look up in one command | split into several commands | the whole command |

**An error in the check itself refuses the call** (`server/failClosed.ts`); its recovery switch is `guardErrors`
([worker-fence.md](worker-fence.md#an-error-in-the-guard-itself-w11665)).

## What this does not stop

The guard is a seatbelt, not a security boundary (its own header says so). Here is what still gets past it.

**Ben's decision (2026-12-10 12:52 UTC, on w8934's card):** a member's worker keeps the machine's own GitHub login, and
the portal's command checks stand ("Keep the machines' own login and rely on the portal's command checks."), and `main`
gets no ruleset for now ("No ruleset for now."). So the credential and GitHub-side fixes below are not built; they are
what to reach for if that changes. A person with no portal login (a player through FFBox, a Discord user) holds no owner
role, so a worker they drove counts as a member's (Ben, same card: "yes. only people give logins can access this portal").

**Since then (w11633, lothsahn):** "We should only use GitHub from the vault". A run uses its person's vault token; the
machine's own login is lent only to a run with none, and only while `machines.githubVaultOnly` is off ([vault.md](vault.md)
13.9). The command checks stand as they were.

- **The credential.** A member's run holds an owner's GitHub token: the machine's gh login, or the vault token it was
  given. Code the worker runs (a node or python script, a build step, a test, a curl the guard does not recognise) can use
  that token directly. The real fix is a token that cannot write the repo: an organisation GitHub App installation token
  minted without ff-factory, or each member's own token. Both need a secret; not chosen for now (above).
- **GitHub's own rules.** `main` has no branch protection and no ruleset (read 2026-12-09:
  `repos/Final-Factory/ff-factory/rulesets` is empty and `branches/main/protection` is 404). A ruleset requiring a PR and
  blocking force pushes and deletion is an owner's act on GitHub; not chosen for now (above).
- **Code the worker runs.** A script (node's `fetch`, python's `requests`), a build step or a test can do what the commands
  above cannot. The guard reads commands, not programs.
- **Returns and piped text it does not follow** (w11721). Every return written in a command counts as run, also one on a
  branch that may not run; returns inside loops, functions and aliases are not worked out. Text is judged when
  it reaches a shell by a pipe, a here-string or a here-document; other ways in, and what a program on the way makes of
  it, are not worked out.
- **Spellings it cannot read.** A command assembled at run time and then run: `eval "$x"`, `bash -c "$x"`, `iex $x`, a
  decoded string piped to a shell, a script file it writes and runs, an alias or function from an earlier command. Two
  reviews found many such spellings; each one found is refused and tested, but the list cannot be complete. Only the token
  and the ruleset (not chosen for now) would close them.
- **A value only the run knows.** In a write with its flag first (`gh api -X PUT repos/Final-Factory/ffu/$p`) the owner and
  repository are judged as written; a `$p` read from a file or an earlier command that holds `../../ff-factory/...` is not
  seen (one written in the same command is refused). In Bash, `GIT_DIR=<clone>/.git ff-pr merge <n>` aims ff-pr at another
  clone and is not read; in PowerShell it is refused (w11588).
- **A variable as a flag's value or as the pull request's number**, outside quotes, whose value holds a second `-R`: passes unless
  the value is written in the same command. Refusing it would refuse `gh pr merge $N --match-head-commit $SHA`.
- **The daemon's own pushes.** When a worker stops, the daemon saves its unpushed commits by pushing the branch to the
  clone's `origin` (machine/saveWork.ts, switchBranch.ts, moveRescue.ts). A member's worker that cloned FF Factory's
  repository itself gets its feature branch saved there. A branch alone changes nothing on `main`: a PR or a merge of it
  is refused above, and a ruleset (not chosen for now) would refuse a push to `main`.
- **Standing agents** (the scheduled ones in server/standing.ts) are not given the rule. They run for the system payer.
- **One OS user per machine.** A worker can read another worker's environment or files on the same machine.
- **A portal restart** forgets which live processes were started with the right and who has messaged each session. A member
  who joins after a portal restart is caught at the worker's next launch, not at its next turn.
- **People with no portal login** (a request filed from Discord or FFBox under a player's id) count as members, so an
  owner's worker that takes such a request is refused here. That errs on the safe side; asked on w8934's card.
- **An older daemon** ignores `ownerOnlyRepos` until the automatic update after a deploy.
- **Other repos of ours.** Final-Factory/final-factory-agents and ffbox are not in `OWNER_ONLY_REPOS`. Adding them is one
  line.

## Tests

[server/githubAuthority.test.ts](../server/githubAuthority.test.ts) covers:

- the authority rule (an owner, a member joining, no login, the payer, a cell);
- every refused route above, for a member-driven worker, and each bypass the adversarial review found;
- that a member's message to an owner's live worker, idle or mid-turn, restarts it without the right before the message
  reaches it;
- the routes that stay open: an owner's worker, the game repo and reads;
- that `sandboxGuard` passes the field into the shell check;
- the safe forms above, each beside what stays refused (`server/guardSafeForms.test.ts`);
- that a merge on green of an ff-factory PR is not made for a member's request but is for an owner's.
