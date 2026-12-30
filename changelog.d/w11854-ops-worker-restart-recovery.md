- **Ops worker recovers cleanly after a portal restart cuts off its turn (w11854).** `server/opsWorker.ts` now tracks
  whether an in-flight turn is read-only (`OpsInFlight.readOnly`), waits for the previous `fff-ops@.service` process to
  exit before sending post-deploy/post-restart reports or recovering, clears stale `error`/`statusDetail`/`turnOpenSince`
  session state once the old process exits (and on `start()` / `control()` / recovery errors), listens for `ended` events
  so failed recovery or socket-contention exits do not leave `ops-worker` wedged in `error`, auto-retries only read-only
  jobs and post-restart report turns, and for interrupted mutating/write jobs clears stale state and notifies the owning
  orchestrator without blindly re-running side effects.
