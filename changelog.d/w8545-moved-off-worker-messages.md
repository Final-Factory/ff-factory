- **A message for a worker a request moved off no longer takes the request from its current worker** (w8545, lothsahn).
  `message_agent` with a `work_id` for a worker the request was moved off, while another worker holds it, is refused with
  where the message goes instead and a `… was not delivered (w8545)` line in the request's log; it no longer starts a new
  session in the old sandbox. A session that came onto a request after the request left its sandbox (a stand-down or
  rescue session) never counts as the worker that "works on it", so the w2079 move never takes the request off its active
  worker for it, and forwarded messages (w5942) go to the active worker. The ledger cleanup flags, once per report, a
  request whose last worker report says it was "handed to worker X" while X is off it and nobody else is on it: a log
  line, a note for its people and a notice for the dispatcher. On 2026-12-06 w8487 sat Stalled for 3 h this way. Docs:
  machines.md, orchestrators.md ("Ledger cleanup"). Tests: `w8545MovedOffHolder.test.ts`, `ledgerSweep.test.ts`.
