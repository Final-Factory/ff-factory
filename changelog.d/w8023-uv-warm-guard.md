- **The Unity MCP uv cache warm logs what a guard would refuse (warn only)** (w8023, from w8009's review of #1911): the
  warm runs at the daemon's level and its `--from` may come from `<root>/claude/.claude.json`, which workers can write.
  Each warm now runs first with uv's `--no-build --no-python-downloads`, and its Python with `-I -S` (no `.pth` or site
  code of the package runs); when only the plain run works (a source build, or a Python uv downloads outside the named
  cache), or `--from` is not `mcpforunityserver` pinned to one version, the daemon logs
  `unity mcp: uv warm guard (warn only, w8023) would refuse the warm ...` and warms as before. Enforcement is a later
  change, once every machine's log shows no false hit. Needs a daemon update.
