- **A Windows CI job's memory is measured whole** (w11487, lothsahn). The count of what a CI job may still grow by (#2763)
  walked down from the runner's worker, but a Git Bash step leaves compilers whose parent has ended: "gate" was measured at
  0.1 GB on beast and lothdesktop. A job counted a flat 10 GB on top of what it held, and after three runs almost nothing. A
  process now also belongs to the job whose runner its environment names (`RUNNER_TEMP`), a job is measured only when the
  environments could be read, and the peaks those computers had kept are dropped (`machine/ciJobMemory.ts`).
