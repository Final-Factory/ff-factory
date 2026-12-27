- **`test_history` and the CI scoreboard show today's CI again** (w11630): since the hub was split from Final Factory on
  2026-12-25, CI runs are recorded by Final Factory's own cell, while the tool and the dashboard's `/api/ci-metrics` read
  the hub's old copy, which stopped at 22:29 UTC that day. The hub now asks the cell, and says so when the cell does not
  answer.
