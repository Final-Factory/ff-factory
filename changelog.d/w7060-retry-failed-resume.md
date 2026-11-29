- **A CI runner whose resume fails is no longer left suspended with no record** (w7060, from w7010's review). When the
  daemon's resume of a suspended runner listener failed (PowerShell did not start, its 60 s ran out, OpenProcess failed),
  the load gate logged `could not be resumed` and dropped the entry from `ci-load-gate.json`, so the listener could stay
  suspended (offline on GitHub) for good. The entry now stays and the resume is tried again after 30 s, doubling to every
  10 minutes; a pid that is gone or reused is still dropped. Every machine. Needs a daemon update.
