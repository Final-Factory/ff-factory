- **With `childFenceMode` `on`, a project's daemon again saves and clears the folders of closed workers** (w11561, lothsahn). Both
  clean-ups were left out there, because a link swapped in while they read could have put another file of the computer's user into a
  rescue branch or an archive. They now read inside the workers' fence and take what they read through a pipe: commits go into a
  repository no worker can write, which alone is pushed with the GitHub token, and archives go to `<root>/tmp-daemon/closed-temp`, which
  no worker can read. Windows, macOS and Linux. Nothing changes while `childFenceMode` is `warn`, the default. See
  docs/multi-project.md §3.2.
