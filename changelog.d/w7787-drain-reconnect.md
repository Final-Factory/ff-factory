- **Fewer portal stalls from place-again retries, daemon reconnects and the FFBox state save** (w7787):
  - A worker the light-folder sweep released with no branch now resumes in a light folder or on an agent seat. Before, it was
    sent from game slot to game slot, and each daemon refused to switch to branch '' ("branch name is empty"). That was 151
    refusals in two hours on 2026-12-02, 4 workers every 10 minutes, and a 1.4 s block at 20:54Z.
  - Sessions changed by a daemon's burst of messages are checked for a changed "at work" list once per 100 ms, in one
    placement pass. Before, every session event was checked in its own pass (a 4.5 s block at 20:35:34Z, a deploy's reconnect).
  - The FFBox provider's state file is written in the background, like the other snapshot files. Before, it was stringified
    and fsynced on the loop (4.8 s at 19:56:38Z, 1.2 s at 21:13:41Z).
  Needs a portal deploy.
