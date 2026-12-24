- Daemon start (w11127): five more small file calls no longer hold the daemon: the look at each agent's heartbeat, the check of
  the daemon's own sccache, the checkout pin's file, the bench queue's priorities and the clean-up's look at submodules. After
  BEAST's restart of 2026-12-24 20:54 UTC each of them held it for 5 to 12 s.
