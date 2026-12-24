- **Each computer keeps free what its own FFU builds really add** (w10337): on m3 one normal pull request added about 18 GB to a
  build slot that was let in for 10, and the drive fell from 31.7 to 14 GB free in 12 minutes. `ffu-slot release` now writes what
  the builds added; from three such builds on, a take needs their upper quartile (at most 24 GB) when that is more than the fixed
  14 or 10 GB, and placement and the clean-up's floor use the same number. A warm slot of the worker's own branch still never
  waits. Nothing changes on a computer whose builds add less. Way back: `ffuTakeAdmissionMode` `warn` (docs/ffu-sandboxes.md).
