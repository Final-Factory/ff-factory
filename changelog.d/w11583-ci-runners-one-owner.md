- **Only a computer's main daemon manages its CI runners** (w11583, lothsahn). On a computer whose game sandboxes were handed to a
  project, the project's daemon shares the worker root and managed the same runners: on LothDesktop it removed both FFU
  runners' `.ff-compile-cache.env` a second after the main daemon wrote them, so their jobs ran without the compile cache. It
  could also clear a person's hold and a timed run's pause from the shared state files, take the bench-quiet lock, carry on a
  runner move, sweep the shared FFU slots and overwrite their mode files. All of that is now the main daemon's alone
  (`machine/ciRunnerOwner.ts`), which never gives the runners up, so a disconnect needs no hand-back. Docs: multi-project.md.
