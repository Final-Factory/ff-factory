- **The daemon warms the Unity MCP's uv caches for a `uvx --from <pkg>` server without `--offline` too, and never skips a
  warm silently** (w8006, found by w5691 on m3): m3 reads its server from `~/.claude.json` with no `--offline`, so the warm
  was skipped with no log line, `<root>/cache-medium/uv` was never made and `<root>/cache/uv` held 8 KB; its agents fetched
  the package at their first start (1.64 s cold, 0.04 s warm, 145 MB, measured on m3 with uv 0.13.10). Such a server is now
  warmed as an `--offline` one is (the offline check, then the online fill; the `--offline` path is unchanged), and a server
  that cannot be warmed logs `unity mcp: not warming the uv cache for <whom>: the server (<command>) is not uvx --from <pkg>`.
  Needs a daemon update.
