- **A nightly run's worker on Gemini is told to keep its start command open** (w10543): Antigravity runs every command in a
  Windows job that ends all it started when the command ends (measured, agy 1.5.30), so the night of 2026-12-23 died with
  its start command. The game repo's `nightly_worker.sh start` now stays open there; the worker runs it with `IsDaemon`, or
  its turn would stay open all night. Needs a portal deploy.
