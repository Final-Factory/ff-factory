- **A failed unit-test job names its failing tests on the job page** (w7063). On 2026-11-29 a dozen failed Linux shard jobs
  were read as crashed runners with no failing test. Each one had a failing test: the held-message flake in
  `server/machines.test.ts` (fixed by w7056), main red for an hour on the w7007 installer test, or a pull request's own
  lint failure. Node prints that list under a coverage table of about 6,000 lines. The in-flight test reporter now prints
  an `::error` annotation for each failing test on GitHub Actions, and the shard's step summary lists them. CI only.
