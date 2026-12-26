- **With `childFenceMode` `on`, a project's daemon runs its own `git` and its file work inside the workers' fence too**
  (w11555, lothsahn). A worker could write a program into a clone's git config, or put a link in a folder, in the instant
  between the daemon's check and its work, and have it act outside the fence; a delete could be led to the user's own files. Now the work itself is fenced on Windows, macOS
  and Linux, in each agent's host too, or it does not start, and it is given none of the daemon's credentials. A Linux computer before kernel 7.1 starts no project run in that
  mode, because its kernel cannot close the user's systemd socket; `projectsWithoutSocketFence` in its own `daemon.json`
  accepts that. Nothing changes while `childFenceMode` is `warn`, the default. See docs/multi-project.md §3.2.
