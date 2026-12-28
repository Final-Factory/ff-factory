- **A small computer makes room for the next FFU start by itself** (w11648): with `steady_ffu`, a released slot's old build output
  is trimmed once free disk is under what a new FFU worker needs there, also when nobody stands in line. With every build slot
  held, the disk check no longer asks for a cold build's space (24 GB on m3), so a start is refused for the held slot, not the disk.
