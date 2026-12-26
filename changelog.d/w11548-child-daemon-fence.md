- **A project's daemon on a computer keeps every run inside the worker fence and never lends the computer's own GitHub
  login** (w11548, lothsahn). A light child daemon fences every run to its own root whatever its cell sends, standing agents
  included, and refuses one it cannot fence, with the reason. No child daemon, light or full, reads or lends the computer's
  `gh` login: with no GitHub token in the project's vault a run has none and is told so. A full-profile child keeps its
  parent's fence settings. See docs/multi-project.md §3.2. The daemon also takes only
  the messages on its own list, writes and deletes nothing through a link a run planted, and ends a run left over from before
  that was not started inside the fence. What is still open is listed there.
