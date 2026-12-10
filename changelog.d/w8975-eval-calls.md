- **promptEval's `--json` keeps every call of each trial, and S2 wants a timeout above 30 minutes** (w8975): each arm's
  `runs` holds each trial's verdict, how it ended (done, out of turns, timed out) and every call it made, each input capped
  at 600 characters; the printed first actions mark a trial that ran out of turns or timed out. S2 (w1874, a build killed at
  30 minutes) passes only when the build starts with `run_in_background` and a timeout above 1,800,000 ms: before, a
  background command with no timeout passed, though the Bash tool gives it 30 minutes. A build through `unity-slot run` or
  through a script the trial wrote with the build in it counts on the same terms. Needs a daemon deploy for `ff-eval`.
