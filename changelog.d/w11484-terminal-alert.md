- **Leftover terminal windows piling up on a Windows machine now file their own bug** (w11484, lothsahn). LothLaptop went from
  0 to 204 open Windows Terminal windows in under three hours and nobody heard until no new one would open. The portal now reads
  the counts in each 10-minute usage sample and files one request when a count is 10 or more above its lowest of the last
  24 h, twice in a row; further rises add a line to that request. Docs: portal-logs.md.
