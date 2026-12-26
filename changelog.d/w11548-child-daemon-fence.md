- **A project's daemon on a computer can keep every run inside the worker fence and never lend the computer's own GitHub
  login; for now both only warn** (w11548, lothsahn). Two keys in the computer's own `daemon.json`, which no cell can reach:
  `childFenceMode` and `childGithubMode`. `warn` (the default) changes nothing and logs what `on` would do to each run. With
  the fence rule `on`, a light child fences every run to its own root whatever its cell sends, standing agents included,
  refuses one it cannot fence with the reason, takes only the messages on its own list, and ends a leftover run that was not started
  inside the fence. With the GitHub rule `on`, no child, light or full, reads or lends the computer's `gh` login: with no
  GitHub token in the project's vault a run has none and is told so. See docs/multi-project.md §3.2, which also lists what
  is still open.
