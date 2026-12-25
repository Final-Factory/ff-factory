- **A Unity editor that waits for memory gets its turn, and a running CI job's memory is no longer counted twice** (w11487,
  lothsahn). An editor waited over 3.5 hours on BEAST on 2026-12-25. Each running CI job counted a flat 10 GB on top of the
  memory it had already taken; it now counts what its kind of job has been measured to peak at less what it holds
  (`machine/ciJobMemory.ts`). And nothing held the memory for the waiting editor: after 10 minutes new worker builds wait
  behind it, and after 20, only when CI holds the memory, the CI runners there take no next job until it has started, at
  most an hour at a time (`machine/editorTurn.ts`). No running job or build is stopped. Over 30 minutes the request's row and
  the dispatcher name what holds it and the computers with room. Every computer, the same lengths. Docs: unity-lifecycle.md.
