- **`fffctl cell logs ID` reads a project cell's journal and the kernel's out-of-memory kills in it** (w11542): read-only
  and redacted with the hub's and the cell's vault values, with `--since`, `--until` (UTC), `-n` and `--oom`. The ops worker
  may run it, and `fffctl --help` and `fffctl cell --help` too. `portal_logs` has a new source, `cell_oom`, with the kills
  of every cell. Of the kernel's lines only the parsed kills are shown (`server/cellOom.ts`).
