- **The Unity MCP uv cache warm runs uv only in the daemon's own cache** (w8101, from w8085's review): uv probes its
  Python with a script it writes into the cache it is given, and a worker who can write the agents' cache could swap it
  while the daemon warmed. The enforced warm now runs every uv command against `<daemon>/uv-warm/cache`, then copies the
  wheel, archive and index entries agents' `uvx --offline` needs into their cache, refusing any link on the way and
  running nothing from it. The warn route (`"uvWarmGuard": "warn"`) is unchanged. Needs a daemon update.
