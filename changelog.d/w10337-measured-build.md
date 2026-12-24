- **Each computer keeps free what its own FFU builds really add** (w10337): on m3 one normal pull request added about 18 GB to a
  build slot that was let in for 10, and the drive fell from 31.7 to 14 GB free in 12 minutes. `ffu-slot release` now writes what
  the builds added to a slot handed over warm; from four such builds on, the clean-up keeps their upper quartile (at most 24 GB)
  free when that is more than 14 GB, and a build that starts beside another one still writing needs and reserves that much. A
  build alone on its computer, and a warm slot of the worker's own branch, wait no longer than before. A computer whose
  hand-overs add less keeps the fixed rule. Way back: `ffuTakeAdmissionMode` `warn` (docs/ffu-sandboxes.md).
