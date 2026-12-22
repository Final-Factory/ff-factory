- `fffctl user probe --browser NAME` (w8927): the throwaway probe login drives the live portal in headless Chromium, at a
  desktop and a phone size, with the release's own `e2e/probe/NAME.spec.ts`; each test is a PASS or FAIL line and the
  stills come back as attachment ids. The first script, `master-view`, checks All projects: a message to each project
  comes back, and a card from each is answered and goes. A probe login's own orchestrator never starts: the probe
  answers it with a line and a card, so the check spends nothing. The ops worker can run it (`fff-ops-priv`), and
  fff-update fetches the browser at each release, since the ops worker reaches no internet.
