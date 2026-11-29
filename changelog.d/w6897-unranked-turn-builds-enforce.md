- **A person's turn gets the quiet machine** (w6897): while a person plays, every batch build but the nightly's now drops
  to idle priority, and a timed run with no worker session stops every build but the nightly's and a frantic one (an urgent release keeps running), whatever the priority of
  the worker that started it. Before, a build of a normal-or-higher worker was left running at full speed. A worker's own
  timed turn still leaves builds of higher-priority work, as before.
