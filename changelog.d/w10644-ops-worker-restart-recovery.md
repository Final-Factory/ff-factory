- **Ops worker auto-recovers after a portal restart cuts it off mid-task** (w10644, ben). Previously, a portal restart
  mid-turn left `ops-worker` stopped and only sent a passive notice asking the orchestrator to resume it by hand, while
  `ops-worker.json` tracked no in-flight turn state and did not wait for a still-live `fff-ops@.service` process to exit.
  `OpsWorker` (`server/opsWorker.ts`, wired in `server/agents.ts`) now persists the active `inFlight` turn in
  `ops-worker.json`, preserves and delivers its result once if one was produced before delivery completed, and otherwise
  waits for the previous ops-worker process to exit (`fff-ops@*.service` on Linux/systemd) before cleanly retrying the
  interrupted task and delivering the result to the requesting orchestrator (bounded and idempotent across repeated
  restarts).
