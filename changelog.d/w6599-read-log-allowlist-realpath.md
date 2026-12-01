- **The worker read log's PATH allowlist follows links** (w6599, from BEAST's warn check w7410): a PATH folder that is a link or
  junction counts by its real folder too, so BEAST's lookups under nvm's `AppData\Local\nvm\v23.7.0` (the target of
  `C:\nvm4w\nodejs`) stop being flagged; and git's probe of a bare `<PATH folder>\.exe` counts as a lookup. Still warn only,
  and still r411's (a) list and nothing more. Needs a daemon update.
