- **A message for a worker a request moved off no longer takes the request from its current worker** (w8545, lothsahn).
  `message_agent` with a `work_id` for a worker the request was moved off, while another worker is on it, is refused
  with the worker holding it, how to reach the old worker (without `work_id`) or give the request back (`decide_work`
  link), and a `… was not delivered (w8545)` line in the request's log; it no longer starts a new session in the old
  sandbox that the w2079 move then counted as the request's worker. With nobody else on it, it starts it again as
  before. A worker whose last report handed the request to a worker it was moved off is no longer counted as its
  worker by the w2079 move, forwarded messages or this refusal. The ledger cleanup now flags, once per report and on every pass, a request whose last worker report says it
  was "handed to worker X" while X is off it and no other worker holds it: a log line, a note for its people and a
  notice for the dispatcher. On 2026-12-06 w8487 sat Stalled for 3 h this way. Docs: machines.md, orchestrators.md
  ("Ledger cleanup"). Tests: `w8545MovedOffHolder.test.ts`, `ledgerSweep.test.ts`.
