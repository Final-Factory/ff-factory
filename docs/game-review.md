# Game review: a change to the game waits for a person

w11793. lothsahn, December 2026: "Please have me review all functional game changes to ff1 before they get filed. ... Test
changes are fine, I'm only talking about functional changes to the game. Game crashes hangs and stalls can be fixed
automatically. ... I'd really like the review to happen before we start work."

The portal enforces it, in two places:

- **At filing**: a request that would change the game is held for a reviewer before any worker starts.
- **At the merge**: a pull request that changes the game's files does not merge unless its request was approved, was asked
  for in a person's own words, or fixes a crash, hang, stall or desync.

There is no second approval system. A held request is an ordinary `approval: pending` one
([intake.md](intake.md#approval-caps-and-auto-approve)): the same reviewers (`intake.reviewers`), the same Approve and
Decline, the same list (the Dispatcher page's **Intake** and **Waiting on input** tabs). It uses no agent place, and no
card is sent for each one.

Code: `server/gameReview.ts` (the decisions, no side effects), `server/gameReviewMerge.ts` (reads the pull request),
`Orchestrators.reviewGame` and `gameMergeCheck` (the holds), `machine/gameReviewGate.ts` (a worker's merge asks the portal).

## Modes

| Mode | At filing | At the merge |
| --- | --- | --- |
| `off` | nothing | nothing |
| `warn` (default) | logs `would hold` | logs `would refuse` |
| `on` | holds | refuses, and puts the request back to waiting for a reviewer |

The rule belongs to a repository, not to a name in the code: `gameReview` on its entry in `server/repoCi.ts` holds the
default mode, the exemptions and the paths that are not the game. Only `Final-Factory/FinalFactory` has one. FFU, the
portal and every other repository and project have none and are never held at filing.

A request that names no repository is FF1's when its title names FF1, also beside FFU. It is FFU's when its title opens with
"FFU" or its text reads as FFU work. The game project's work for another repository is recorded as `other`, and held only if
its pull request changes FF1.

An owner changes it live with `set_app_config`, key `gameReview`; it needs no restart:

```json
{ "Final-Factory/FinalFactory": { "mode": "on", "exempt": { "desync": false } } }
```

## Kinds

| Kind | At filing | May its pull request change the game? |
| --- | --- | --- |
| `crash`, `hang`, `stall` | starts | yes |
| `desync` | starts | yes |
| `trunk`: the server's own request for a trunk that does not build, or a batch revert that conflicts | starts | yes |
| `tests`, `tooling` (nightly, bench, CI), `docs`, `stills` | starts | no, it is held at the merge |
| `diagnosis`: a nightly, merge review or FFBox job that finds out why | starts | no, a game fix is handed up |
| `other`: work for another repository | starts | no, it is held at the merge |
| `game`, `unclear` | held | after approval |

Every kind but `game`, `unclear` and `other` can be switched to held with `exempt: { "<kind>": false }`.

- **`desync` is not lothsahn's words.** They named crashes, hangs and stalls. Desyncs are exempt by the orchestrators'
  reading of the earlier intake rule. `"desync": false` holds them.
- **`trunk` was added while building this**, so that a red trunk does not wait for a person.
- A nightly failure counts as `crash`, `hang` or `desync` when the lab's own oracle line or desync reports say so for every
  result in the request. A worker's word does not. If the worker finds a crash the lab did not name, the request is a
  `diagnosis`, and its fix waits for one approval at the merge.
- A fix kind comes from the report's own kind or from the title, never from the brief, which often names a crash in passing.
  A title that also adds or rebalances something is not a plain fix and is held.
- A regression check, a guarding test, a timing, a clip or a "Verify ..." starts, whatever verbs its title holds, unless a
  later part orders a change ("..., and fix what breaks"). Many of them end in a game fix: that is held at the merge.
- "Still" is a picture only as a noun ("a still of the menu"). "The card still lists Charge" is a bug in the game, and held.
- An orchestrator may declare a kind for an unclear request (`change_kind` when it files), but only `tests`, `tooling`,
  `docs`, `stills` or `diagnosis`, which the merge check stands behind. The kind is recorded once, at filing: a worker
  cannot change it, and a new title changes nothing.

A nightly or merge review job is told at its start to fix scenarios and tests, and to hand up a game fix with
`hand_up_requests`. The handed-up request is then held like any other. Filing it is not approving it.

## What workers are told

FF Factory's prompts and briefs say the same as the check (w100240), in one wording kept in `shared/gameHold.ts`: a
functional change to FF1 needs a person's yes before work starts; tests, tooling, reference stills and fixes for crashes,
hangs, stalls and desyncs do not. Any other FF1 bug is investigated, reproduced and handed up as a brief that says what
players see now, what would change, which players and saves are affected, the evidence, and whether FFU has it too.

- **Asking for the yes.** An intake worker that found the cause ends with `DESIGN-QUESTION: game change: <what would
  change>`. The request becomes a pending approval, with one card to the reviewers. Approve starts the fix and clears the
  merge; Decline closes the request. A `DESIGN-QUESTION` without those words stays a question, and its answer is not a yes.
- **The pull request's line.** An FF1 pull request that touches game files carries `Game change: fixes a <crash, hang,
  stall or desync>: <what stopped>` or `Game change: approved by <name> (w<request>)`. The `evidence-gate` skill's
  `pr_evidence.py` refuses the merge without it. The portal does not read that line: it checks its own record.

## A person's own words

A request is not held when a person asked for that change themselves. What counts, all checked by the server:

- words quoted by an orchestrator and found verbatim in that person's own message this turn, or a sentence of that message
  that asks for the change;
- words another project's portal signed for (`portalAsk`), an FFBox developer request in the developer's own text, or an
  owner's own Discord reply;
- a prompt a person typed on the dashboard to start an agent.

The words must be about the request: four words or more, sharing words with its title, not a question and not "not yet". A
bare "yes" or "go ahead" is held, because it does not say to what. `humanAsked` alone is not enough, and neither is a
worker's, a report's or an orchestrator's account of what somebody said.

If the person asks for it later, their words given to `update_work` end a hold made at filing. A hold made at the merge ends
only with a reviewer's approval.

## The merge

Merge on green, `ff-pr merge` and a worker's own `gh pr merge` or REST merge ask the portal first. It reads the pull
request's files. Tests, editor code, docs, specs, scripts, CI files and a release's version bump are not the game; every
other file is.

If the game changes, each request behind the pull request must be cleared:

- Those requests are the ones the pull request names among the merging worker's own. If it names none of them, all the
  worker's open requests count, so naming somebody else's approved request passes nothing. A declined request always counts.
- A request merged into another keeps its approval there. So does the parent of a timed run, a pair run or a folder save.
- One approval covers later pushes to the same request.

In mode `on`, a refusal names the files, says what is missing and who can approve it. The request then shows as waiting on
the reviewers, never as silently stuck. Approved, the merge goes on by itself where merge on green was set, and otherwise
the worker is told. Declined, it stays refused. If a later push takes the game change out, the hold ends.

When GitHub or the portal cannot be read, the answer is "try again", not a pass.

## Requests from before go-live

A request with no record, or one recorded while the mode was `warn`, is never stopped: its pull request merges, and the log
says `would refuse`. Only requests filed after the switch to `on` are bound.

## What it does not catch

- An old request that is reopened, by the rule above.
- A crash fix that also changes the game in the same pull request.
- A merge outside the portal: a person on GitHub or in their own shell, FFBox's own merges, a GraphQL merge.
- A pull request with no request in the ledger, or a worker on a portal request. Both are logged.
- A reviewer's approval of a diagnosis also covers the fix it leads to.
- Work started through `/mcp` is checked only at the merge.
- A machine on older daemon code does not ask until it updates.

## Reading the log

Every decision is one line in the journal of the portal that holds the repository's requests — for FF1, the `final-factory`
project cell (`fff-cell@final-factory.service`), read via `portal_logs` with `source: "cell"`, `project: "final-factory"`,
`grep: "game review:"` (readable by the ops worker and a hub owner's orchestrator; on a single-portal install, `source: "portal"`):

```
game review: filing would hold w123 source=nightly kind=game "Belts drop items": ...
game review: merge would refuse w124 source=request kind=tests "...": Final-Factory/FinalFactory#4986: ...
```

`scripts/game-review-replay.ts` runs the same decisions over past pull requests (`--prs`) and over a ledger file
(`--work data/work.json --days 7`, on the computer of the portal that holds the game's requests).

## Switching it on

1. Deploy in `warn`. Machines take the merge check with their own update.
2. After 24 hours, count the `game review:` lines in that cell's journal by source and kind. Look for wrong holds (tests,
   tooling and crash fixes) and for misses (game changes that started).
3. An owner sets `gameReview` to `on` on that project's portal (`set_app_config`, key `gameReview`). `off` or `warn` undoes
   it at once; requests already held stay until they are decided.
