- **The daemon and agents run the pinned gh 2.106.0** (w7004 step 4): its folder goes on agents' PATH after the pinned uv's,
  so the gh-app shim, `ff-pr` and agents' shells find it first, and the daemon's own gh (its login watch, `trustedGh`, the Low
  self-test, the baseline's `gh` probe) is the same one, decided once per start and logged. On Windows that is
  `<root>\tools\gh\bin\gh.exe`, used only when its whole-tree stamp checks; on Mac and Linux `<daemon folder>/gh-2.106.0/bin/gh`.
  Until it is placed, the computer's gh, as before. Tests: `agentUvGh.test.ts`, `sharedCaches.test.ts`, `evidenceGate.test.ts`,
  `baseline.test.ts`, `uvWarm.test.ts`.
