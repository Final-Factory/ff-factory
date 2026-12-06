- **A message for a worker a request moved off no longer takes the request from its current worker** (w8545, lothsahn).
  `message_agent` with a `work_id` for a worker the request was moved off, while another worker is on it, is refused
  with the worker holding it, that a stand-down needs no message (`stop_agent` ends the old worker) or how to give the request
  back (`decide_work` link), and a `… was not delivered (w8545)` line in the request's log; it no longer starts a new
  session in the old sandbox that the w2079 move then counted as the request's worker. With nobody else on it, it
  starts it again as before; beside a worker still on it (one that said DONE for its part) the session it starts is
  marked as the request's rescue session (`rescueSessions`), and a deliberate link or message clears the mark. The w2079
  move and this refusal never count a rescue session as the request's holder, and when its turn report's still-open line
  hands the request to a worker on it or one it was moved off ("w8487: still open: handed to worker 1d9bd364", "w8500:
  still open: moved to worker e85161c5", the plain form only: "passed to worker X to rerun the tests; I merge after"
  keeps it) it is taken off the request and the request is checked for a close at once, so
  the real worker's DONE closes it. A worker placed any other way keeps its request whatever its report says. The ledger cleanup now flags, once per report and on
  every pass, a request whose last worker report handed it to worker X while X is off it and no other worker holds it: a
  log line, a note for its people and a notice for the dispatcher. On 2026-12-06 w8487 sat Stalled for 3 h this way, and
  w8500 stayed open 2.5 h past its worker's DONE behind a stand-down session. Docs: machines.md, orchestrators.md ("Ledger
  cleanup"). Tests: `w8545MovedOffHolder.test.ts`, `ledgerSweep.test.ts`.
