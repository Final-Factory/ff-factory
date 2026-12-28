- **Biscuit's CI runners no longer stay parked over full swap while plenty of memory is available** (w11788): free swap
  counts only while less than 16 GB is available, and swap filling by 1 GB in a minute now pauses the runners by itself.
  A Unity start likewise ignores low free swap when plenty of memory is available and swap is not filling.
  The numbers are a setting (daemon.json `memGate`), and the gate's log lines now say why it closed, for how long, and what
  swap traffic and memory pressure were (docs/unity-lifecycle.md).
