- **A login made from the command line opens a project tab at once** (w8913). The hub tells a project's cell about a
  person before it passes on that person's first request there, when the cell has not had them yet. A login made by
  `fffctl user add` or `fffctl user probe` used to reach the cell only on the next 15-second push, and its first
  request there was refused (the probe's `/p/<project>/api/me` check answered 401).
