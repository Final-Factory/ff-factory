- **The Windows test files nearest the 180 s limit take about half as long** (w11727, lothsahn). Eleven files that took
  114-175 s on a slow GitHub runner are split into files that run side by side, every case kept; the slot take tests build
  the native git hook once per file, not once per case.
