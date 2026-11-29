- **A move now saves the old worker's work on LothDesktop** (w6998, the move rescue's `"on"` stage, after lothsahn's go).
  When a request moves off LothDesktop, its daemon commits the worker's uncommitted files and unpushed commits beside each
  checkout (never changing it), pushes them to a `rescue/ffu-slot/…` or `rescue/move/…` branch, and publishes the temp
  folder as a `.tar.gz` attachment. A failed push publishes a git bundle instead. The new worker's handover names each
  branch and attachment. If LothDesktop is offline at the move, the rescue runs when it is back, and the new worker is told
  then. Every other computer turns it on with the owner's set_app_config `moveRescue {"default":"on"}`, and `"off"` is the
  recovery switch. The fixes from the independent review (w7016) are in: the archive fits the attachment cap, staged files
  are kept, no hook or program a worker could plant runs during the rescue push (it pushes only to the GitHub https URL, with git's local transports shut), a proxy or TLS setting in a checkout's own config can no longer send any daemon git call (and its token) to another host, nothing is written through a link the worker planted (the rescue works in a folder of the daemon's own), no file outside the temp folder gets into its archive, the bundle works in a clone with many branches on Windows, publishing works for a worker that has moved, and a pending rescue is given up
  after 7 days or 5 failed tries. Needs a portal deploy and the daemon update; until LothDesktop's daemon has it, the rescue there only reads. Docs: machines.md ("The move rescue").
