- **The w6899 Python test passes on BEAST too** (w11610, lothsahn). Its made-up worker root, `F:\ffw`, is BEAST's real one,
  and the baseline probe looked for the agents' pinned Python on the real disk instead of through the test's `exists`. The
  probe now asks `exists` first (`machine/baseline.ts` `agentPythonCommand`). What a live daemon finds and runs is unchanged.
