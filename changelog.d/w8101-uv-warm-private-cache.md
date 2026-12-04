- **The Unity MCP uv cache warm runs uv only in the daemon's own cache** (w8101, from w8085's review): uv probes its
  Python with a script it writes into the cache it is given, and a worker who can write the agents' cache could swap it
  while the daemon warmed. The enforced warm now runs every uv command against `<daemon>/uv-warm/cache` (closed to other
  accounts, labelled Medium), then copies the wheel, archive and index entries agents' `uvx --offline` needs into their
  cache, running nothing from it. The copy, and the daily `uv cache prune` of the workers' cache and of each slot's uv clone, run with the workers'
  own rights (a Low copy on Windows, their fence on macOS, their write lock on Linux), so a link swapped in mid-copy
  sends nothing where they could not write. With the shared lock on, the workers' cache is written as a worker locked
  before the switch would (macOS, Linux), or as the daemon only once it is labelled and holds no link (Windows). The
  daemon's own folder is only ever one it made closed; any other is moved aside untouched. The warn route (`"uvWarmGuard": "warn"`) is unchanged. Needs a daemon update.
