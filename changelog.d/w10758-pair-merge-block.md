- **A worker cannot merge a pull request by hand while its pair test runs** (w10758, lothsahn). On 2026-12-24 23:34Z a worker
  resumed by an update's restart merged ffu#3453 while the pair it was in was still being tested. The gh shim
  (`machine/ghMergeCheck.ts`) now asks the portal before every merge (`gh pr merge`, `ff-pr merge`, the API's merge) and stops
  with the reason while the pull request waits for, is in or has just passed a pair test, or was taken out of one untested. A
  portal that does not answer for 90 s stops the merge too. Setting `ciPairMergeBlock` "off" turns the block off at once.
