- **A compile killed for memory under sccache counts as a machine fault** (w10816): the rerun guard and FFU's main-red
  detection now read `sccache: Compile terminated by signal 9` as a kill, beside the same memory evidence as before and
  only when the log holds no real failure (ffu job 158967164152 was bisected for one).
