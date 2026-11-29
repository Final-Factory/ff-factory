- **The agents' python, picked up without a second update** (w7004 step 6d): the daemon looks again each minute while
  the agents' pinned python is missing, so the python an update places after the daemon restarts is used at once, and
  on Mac and Linux the `python` shim is rewritten to it.
