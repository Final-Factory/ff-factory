- **Confirmed groups stay together when the lead is re-queued or marked `ffu_build: true`** (w11771): `groupBucket` now
  compares effective `isFfuCargoWork` instead of raw `ffuBuildMark`, and `groupToStart` no longer splits a member whose
  non-exclusive `groupHeld.needs` went stale after the lead's queued computers changed.
