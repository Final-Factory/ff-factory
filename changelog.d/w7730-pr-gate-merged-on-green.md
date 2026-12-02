- **A request waiting for a pull request to merge starts in the same blocker-watch look that merges it on green** (w7730,
  lothsahn: "find why the pr-merged gate didn't fire for ffu #1474 and fix it"). The watch reads every gate's pull request
  at the start of a look, which takes about five minutes when many gates are open, and only then judges each request. When the
  merge-on-green pilot merged a PR inside that look (ffu#1474 for w7603 at 15:53Z on 2026-12-02), the other requests waiting
  for it (w7631) were judged on the "open" read from before the merge and held until the next look. FF Factory now records
  its own merge and judges those requests again in the same look. A gate set after the cached read of its PR (a PR already
  merged when the gate was set) reads it again at the next look instead of waiting out the two-minute cache. Tests: `prGateMerge.test.ts`.
