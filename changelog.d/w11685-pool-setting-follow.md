- **Settings says when a project keeps another Account pool setting than the main portal** (w11685, lothsahn), on both pages, with one button that
  makes the project follow the main setting. A choice made since the page was opened is never replaced.
- **A worker carries on when its person's Account pool setting changes from a Google account to a Claude one** (w11685). It starts fresh with its
  hand-over at its next message, or waits for room there; before, it stopped with an error. Claude to Google already did. The same when
  the last Google sign-in they may use is removed.
- **A worker on an account's older sign-in is described as that** (w11685) in `portal_logs` `cell_agents`, not as on an account the project no longer has.
