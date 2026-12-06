- A stand-down session put on a request beside its real worker is marked as its rescue session on every route, the old
  session put back in place included, with a line in the request's log; the mark stays until a deliberate give-back
  (`decide_work` link), goes with the session when requests merge or it is moved for room, and a forwarded message never
  picks it as the request's worker. A rescue session that ends its turn with nothing of its own pending lets the request
  go, so the real worker's DONE closes it (w8661).
- A stand-down with `work_id` for a worker a request moved off is refused while the request's new worker is still
  starting, instead of starting a second session beside it; findings keep 6,000 characters of a worker report, its last
  lines included, so a long report's still-open line is kept for the hand-over check (w8662).
