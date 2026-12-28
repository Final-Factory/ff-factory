# Model evals from a worker's shell: `ff-eval` (w8920)

A model eval (`scripts/promptEval.ts`, the worker-prompt eval of w8914; `scripts/ownerAckEval.ts`, the bug-thread judge)
starts the Claude Agent SDK, which needs a Claude login. A worker's login is the vault token the portal puts in its launch
spec ([vault.md](vault.md)); its claude has it, its shell never does, so the eval run from that shell answered "Not logged in
· Please run /login". `ff-eval` runs it through the machine's daemon on that same token:

```sh
ff-eval promptEval --trials 5 --json "$TMPDIR/eval.json"                 # today's brief, one arm
ff-eval promptEval --trials 5 --arm today=a.txt --arm new=b.txt --json "$TMPDIR/ab.json"
ff-eval promptEval --only S1,S5 --trials 2 --model opus --effort medium
ff-eval ownerAckEval [model]
ff-eval moveTrial [--context handOff|resume | --long 90000]              # below: "The move trial"
ff-eval --max-usd 30 promptEval ...                                       # the run's cap: $20 unless named, at most $60
```

It prints the eval's own output, writes `--json` where you name it, and ends with what the run spent:
`ff-eval: run <id>: <n> model call(s), $<usd> of a $<cap> cap, tokens ..., <s> s; charged to your request`. Its exit code is
the eval's. promptEval's `--json` keeps, beside each arm's pass count, its `runs`: each trial's verdict, how it ended
(`done`, `turns` when it ran out of turns, `timeout`) and every call it made, each input capped at 600 characters, so a
failing judge can be read without running it again (w8975). A run can take a while (promptEval at five trials makes about 50 model calls): start it with the Bash tool's
`run_in_background`, not in the foreground. Outside an FF Factory agent's shell (no `FF_DAEMON_RPC`/`FF_DAEMON_TOKEN`) it
says so: run the script with node on your own login there, as before.

An `--arm` file is the appended system prompt (`node scripts/promptEval.ts --dump brief.txt` in your checkout writes
today's), optionally followed by context sections, each opened by a line `<<<context: LABEL>>>`: the game's CLAUDE.md, a
skill's text. They go ahead of the task in the first message, as a worker gets them. A scenario's `rulesIn` says which
context its rule needs; an arm without it measures the model's default, not the rule (w8914). For a skill split, three arms:
the old skill whole, the old skill cut to its first 20,000 bytes (what survives a compaction), the new core.

```sh
{ cat brief.txt; echo '<<<context: CLAUDE.md>>>'; cat CLAUDE.md; } > with-claude-md.txt
ff-eval promptEval --trials 5 --only S7,S14 --arm brief=brief.txt --arm claudemd=with-claude-md.txt --json "$TMPDIR/ctx.json"
```

## The move trial: two sign-ins (w11759)

`ff-eval moveTrial` runs `scripts/moveTrialEval.ts`: one scratch chat moved between the real Claude Code and the real agy, to
measure what a move keeps ([agy-runtime.md](agy-runtime.md), "One conversation across a move"). It needs a Claude and a Google
sign-in at once, and a session's launch spec holds one. So the daemon asks the portal for the second (`eval_agy`), and
`server/evalAgy.ts` gives it only:

- for this script, which the daemon runs from its own deployed code with one checked flag;
- to a sandbox worker with an open request, never a standing agent, and never a session one of whose requests quotes
  players' text;
- as the sign-in an agy run for that session's person would get now (their Account pool setting, holds and caps).

It runs on a Windows machine whose worker fence is on and whose read fence is enforced, and nowhere else: both sign-ins are in the run's folder while it goes,
so no worker may be able to read that folder, and on Windows the run's processes end with the daemon. The daemon checks this
before it asks the portal, and stops the run if either fence is turned off while it goes.

It goes to the run on its stdin beside the Claude token and is masked in the output in every form it has: the vault's value,
each file in it, and the tokens in those files. The portal logs each hand-out by account name. The run's folder, which holds the
sign-ins while it runs, is removed at its end, and one a stopped daemon left is removed when the daemon starts again. The portal does not keep its answer.
Exit code: 0 everything kept, 1 something lost, 2 the trial did not finish (a side did not run, a stop, a crash), which measures
nothing. Spend is each turn's own tokens at list price; Gemini has none in `shared/spend.ts`, so its dollars are an estimate. The session itself must run on Claude (its own token is the first sign-in).

## What the daemon does (`machine/evalRuns.ts`, op `eval/run`)

- **Only listed scripts, only checked arguments.** `EVAL_SCRIPTS` names each script and the flags it may take
  (promptEval: `--trials` 1 to 10, `--model`, `--effort`, `--only`, `--arm`, `--json`; ownerAckEval: one model name; moveTrial: `--context` or `--long`).
  Anything else is refused with the reason, `--dump` included (it calls no model: run it in your checkout).
- **From the deployed code, not your checkout.** The script runs from the daemon's installed FF Factory code (the commit
  the portal deployed to the machine), which no worker can write; the deploy ships `scripts/eval*.ts` and
  `scripts/*Eval*.ts` with the daemon's code for this (`copyDaemonCode`, `server/machineDeploy.ts`). An eval changed on a
  branch is therefore measured after it merges and deploys; before that, the run uses main's copy.
- **The token never reaches the worker.** The daemon takes the credential from the caller session's own launch spec (the
  session `FF_DAEMON_TOKEN` names) and writes it to the eval's stdin as one JSON line; `scripts/evalToken.ts`, loaded with
  `--import` before the eval, reads it into the process's memory. It is never in the eval's starting environment block, its
  argv or a file: the run's environment is a short list of basics (`EVAL_ENV_KEEP`) with every credential name taken out,
  and nothing of the worker's; its folder is in the daemon's own folder (closed to workers by the read fence) and is removed
  when the run ends. The eval hands the token on as every portal agent does (`agentProcessOptions`: on a pipe on macOS and
  Linux, in the environment of claude on Windows, where workers run at Low integrity and cannot read a Medium process). The
  answer's output and `--json` are masked by the token's value besides. `machine/evalRuns.test.ts` proves each of these
  with a stand-in eval that records what it started with, and fails if the daemon puts the token in the environment.
- **A cap per run.** Each model call's cost comes back on the eval's IPC channel (`scripts/evalSpend.ts` `evalSpent`); the
  eval stops itself at its cap (`FF_EVAL_MAX_USD`, exit 3), bounds each call with what is left (`evalBudgetLeft`, the SDK's
  `maxBudgetUsd`), and the daemon ends the process tree once the total reaches the cap, whatever the script does. A run also
  ends after 2 hours and when the caller hangs up (Ctrl-C, a stopped session). One run per session at a time.
- **Charged and logged like the worker's own calls.** At the end the daemon sends the portal `eval_cost` (dollars and tokens
  by model); the portal adds it to the session's request in the spend ledger as one more turn of that session
  (`SpendStore.recordExtra`, the turn log line carries `ev: "ff-eval <script> <run>"`) and to the day's total, and logs a
  line. The daemon's log has the run's start, its arguments and its end.
- **Off switch.** daemon.json `evalRuns: "off"` refuses the route on that machine.

## Adding an eval

Add the script under `scripts/` with a name the deploy ships (`scripts/<name>Eval.ts`, or `scripts/eval*.ts`), report each
model call's cost with `evalSpent` (and pass `maxBudgetUsd: evalBudgetLeft()` where the SDK takes it), add it to
`EVAL_SCRIPTS` with a check of its arguments, and add a case to `machine/evalRuns.test.ts`.
