- **The worker-prompt eval has its baseline** (w8920, docs/spend.md "Worker prompt eval baseline (w8914)"). The first
  real-model run of `scripts/promptEval.ts`, through `ff-eval` on a worker's own login: 10 scenarios, 5 trials each, Opus at
  medium, $9.67. S6, S7, S9 and S14 passed fewer than 3 of 5 and are recorded as findings; no rule was changed for them.
