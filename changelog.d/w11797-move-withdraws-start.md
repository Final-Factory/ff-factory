- **A moved request's old worker no longer starts from a start already on its way** (w11797, lothsahn). `stop_agent move_to`
  stopped a worker only when it was live, so one whose start was sent but not yet reported began on its old computer beside
  its successor (6124c34a, 2026-12-27). A move now withdraws the start and the undelivered messages on the portal and the
  daemon and marks the worker "do not resume" in the same step. A computer that was offline is told again when it is back, and
  a start that arrives all the same is refused at once. Messages people wrote to the old worker reach the new one once it
  begins. A worker that began a turn is saved or rescued first, as before. Docs: machines.md.
