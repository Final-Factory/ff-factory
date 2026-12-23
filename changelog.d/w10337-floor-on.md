- **A computer still too full for FFU work after a clean-up now gives up released build slots** (w10337). `ffuFloorMode` goes from
  `warn` to `on`: a pass that ends under the 30 GB an FFU worker needs takes the whole build output of slots whose last worker is
  finished, longest unwritten first, one at a time, until there is room. A slot in use or just written, or whose last worker runs
  or has a request still open, is kept. Each is asked about again right before its delete and once more after its rename, when a slot taken in that moment gets
  its folder back whole. Way back: daemon.json `ffuFloorMode` `warn` or `off`. The stale Unity lock rule stays log-only.
  Docs: ffu-sandboxes.md, self-recovery.md.
