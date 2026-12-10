- **A worker can run a model eval on its own Claude login: `ff-eval`** (w8920, docs/evals.md). `ff-eval promptEval --trials 5
  --json out.json` (or `ownerAckEval`) asks the machine's daemon, which runs the listed eval script from its deployed code on
  the credential of the caller session's launch spec, handed to the eval on its stdin, never in its environment, argv or a
  file; the run's output and spend come back. Each run has a cap ($20 unless `--max-usd` names up to $60; the daemon ends
  the run at it), a 2-hour limit and one run per session, and what it spent is charged to the worker's request in the spend
  ledger (turn log `ev`) and the day's total. Before, such an eval from a worker's shell answered "Not logged in". The
  deploy now ships `scripts/eval*.ts` and `scripts/*Eval*.ts` with the daemon's code. daemon.json `evalRuns: "off"` refuses
  it on a machine. `promptEval.ts` and `ownerAckEval.ts` report each call's spend for it (`scripts/evalSpend.ts`). Needs a
  portal deploy and each machine's daemon update.
