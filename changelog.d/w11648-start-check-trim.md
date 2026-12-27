- **FFU starts on a small computer ask for the disk they need** (w11648): with `steady_ffu` and every build slot held, a new FFU
  worker is judged by the slot it will get, not as a cold build (19 GB in place of 24 on m3), and a released slot's old build
  output is trimmed once free disk is under that figure, also when nobody stands in line.
