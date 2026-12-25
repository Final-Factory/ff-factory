- **A passed pair check always reaches the merge step** (w10758): when a grouped repeat check of two pull requests ended
  late in a look of the blocker watch, the "CI finished long ago" sweep of that same look woke the two workers before the
  merge step saw the result, and they merged by hand with no check that main had moved. On 2026-12-24 ffu#3208, #3362 and
  #3465 merged so. The sweep now gives the merge step its normal 5 minutes, counted from the look that finds the pair over.
