- **The Unity MCP uv cache warm refuses what it only logged** (w8023, enforce step): only `mcpforunityserver` pinned to
  one version (no `+local` label), from PyPI, wheels only, with no Python download. The warm no longer runs the cached env's
  Python: it fills the cache with `uv pip install --target` into a folder of the daemon's, which agents' `uvx --offline`
  then starts from, and refuses a Python in a folder workers can write. It drops the daemon's uv index variables, reads no uv config, and the Low warm with no Python pin takes
  no uv-managed Python. A refused warm logs `unity mcp: did not warm the uv cache ...: <why> (w8023)`. The way back is
  daemon.json `"uvWarmGuard": "warn"` (and machine.json where the machine config is enforced) and a daemon restart. Needs a daemon update.
