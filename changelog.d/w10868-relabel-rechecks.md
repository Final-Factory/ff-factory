- **CI metrics: old ffu runs wrongly called rechecks are now first gates** (w10868). Until w10400 a pull request run whose head
  commit merged main was stored as a recheck even when its change had never passed. The portal relabels those rows once, in small
  batches off its main thread, and keeps each old label in `ci_reason_changes`. Runs by reason before 2026-12-23 13:04Z change;
  the daily metrics do not, since they count both reasons together.
