- **Released build slots are cleared within minutes when a computer is short of room for FFU work** (w10337). Clean-up's last
  step left a slot alone for 15 min after its last write and only looked when a pass ran, at most every 15 min: m3 sat at 15 GB
  free with 20 GB in two slots already given back. Under 30 GB free it now looks every 2 min, and a slot given back is ready 5 min
  after its last write or release (15 on Windows, and for a slot freed by a sweep). A pass also says which released slots it kept
  because they were just used. Way back: daemon.json `ffuFloorMode` `warn` or `off`. Docs: ffu-sandboxes.md.
