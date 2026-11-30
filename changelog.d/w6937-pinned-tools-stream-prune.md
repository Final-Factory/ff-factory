- **Mac and Linux: the pinned-tools step streams its output and tidies after itself** (w6937, from reviews r402 and r403
  of #1630 and #1631). `placePinnedTools` runs tools.sh async, so each line reaches the update's log as it comes, and its
  20-minute limit ends tools.sh with its downloads. tools.sh clears stage folders, set-aside copies and half downloads a
  killed placement left (over an hour old), puts back a set-aside copy left with nothing in its place, and once the pinned
  copy is checked removes placed copies of other versions that no running process uses; `worker.ts` drops removed folders
  from the daemon's PATH. Docs: worker-install.md. Tests: `scripts/worker/tools.test.ts`.
