- **A red FFU CI job's cause is read from the step that failed, never from a test that passed** (w11744): ffu main run
  52169923389's "test (Windows)" failed because its temp leak check found `ffu-save-unreadable-KPoVyM`, and was called "the GPU
  is out of memory", a line a passing test printed in a later step that passed. The machine-kill reader, the CI verdict lines
  and the CI metrics now skip what a passing test program printed and read only the failed step. A temp leak is its own cause
  and names its entries, and the `[ffu main RED]` message says what each job's log says, or that the cause is not known.
  Machine kills stored from that line are read again once. Needs a portal deploy.
