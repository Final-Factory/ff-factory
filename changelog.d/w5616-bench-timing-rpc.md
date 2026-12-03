- **The timing audit log goes through the daemon** (w5616): a worker's timing check (`server/timingGuard.ts`) sends its line to
  the daemon's new `bench/timing` call, which appends it to `<root>/daemon/bench.queue/timing.jsonl`, a folder workers cannot
  write, with the caller's session and sandbox from its token. `<root>/tmp/bench.queue/timing.jsonl`, which every slot wrote,
  is only the fallback for a daemon without the call; the bench state's untimed list reads both. Needs a daemon update (the
  workers' hosts keep the direct append until it runs).
