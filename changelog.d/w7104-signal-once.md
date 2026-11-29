- **A turn end the next daemon reads again reaches the portal once** (w7104, lothsahn: the w2625 test's flake on Linux CI
  run 46308319233). A daemon sends an agent host's signal and then saves `daemon.signalled`; killed between the two, the
  next daemon forwarded that turn end again, a second turn end of a turn that ran once. Each signal now carries its host
  start's key (`daemon.key` in the host folder) and its line's end in out.jsonl, and the portal drops one at or before the
  last it took from that host start. An older daemon or host folder sends none, and nothing is dropped. Applies once the
  portal and the machine's daemon both run it. Tests: `agentHost.test.ts` (w7104).
