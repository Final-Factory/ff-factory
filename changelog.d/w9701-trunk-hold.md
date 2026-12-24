- **FF Factory holds a repo's PR CI while its trunk does not build, and has an operator-only mass merge mode** (w9701,
  lothsahn). When two branches' gate runs fail on the same compiler or clippy error (or FinalFactory's `master` run
  fails to build), PR CI in that repo is held: queued and running PR gate runs are cancelled, and workers whose runs
  failed on the break are not woken to re-run. The fix (a PR that changes the broken file, or is marked `fixes-trunk`),
  the trunk's own runs and releases are never held, and merging is never blocked. When the trunk changes the broken
  file or a trunk run builds and lints it again (or after 6 h), each held worker is woken once, a minute apart, to run
  `ff-pr push --merge-base`. Replayed over the measured ffu runs of 2026-12-17 23:00Z to 05:00Z, it holds or cancels 74
  gate runs, 46 of which failed on the break (13.8 runner-hours). `ci_hold` gains `mode: "mass-merge"` (only on lothsahn's or ben's own words) and `merged`: PR CI and the
  trunk's runs are cancelled while a batch merges, the trunk's check runs once after, and the hold lifts when it is
  green. Runbook: docs/orchestrators.md "The trunk-red hold and mass merge mode". Works per repo (ffu `main`,
  FinalFactory `master`). Needs a portal deploy.
