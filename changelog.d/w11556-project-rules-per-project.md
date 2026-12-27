- **The two rules for the projects connected to a computer can be set for one project** (w11556, lothsahn). `childRuleModes` in
  the computer's own `daemon.json`, such as `{ "demo": { "childGithubMode": "warn" } }`, goes before `childFenceMode` and
  `childGithubMode` for the projects it names, so one project without a GitHub token no longer keeps the others waiting.
  Windows, macOS and Linux. Nothing changes until it is set. See docs/multi-project.md §3.2.
