- **Workers' safe commands are no longer refused** (w11653). The guard now reads a plain variable in `gh api` and
  `gh pr edit`, `ff-pr push` after `ffu-slot where` from a folder in no repository, a worker deleting its own rescue branch once
  the remote shows its commits on another branch, and `format-patch --stdout` or a push of a new rescue branch from an FFU slot
  nobody holds. `ff-leftovers end <pid>` ends one process of the worker's own. Other refusals name the form that works, and
  each is counted in the log ([docs/github-authority.md](docs/github-authority.md#safe-forms-that-pass-w11653)).
