- **The Low copy of uv is no longer swept away as a planted file** (w8447): `tools/low` kept only copies named claude, node or
  gh (`LOW_COPY_NAME`). A uv make (w8101's daily slot uv prune) whose copy already had its final name waited on a program
  (the icacls check, or its prune's PowerShell delete of an old copy still running, which BEAST has at every make); a node
  or claude make in that window swept the uv copy as planted ("removed ... not a copy the daemon made"), and the uv make
  answered a path that was gone: BEAST's prune of agent11's and agent13's clones failed with
  `spawn F:\ffw\tools\low\uv-....exe ENOENT`. uv and uvx are now listed (earlier runs' uv copies go as old copies), and the
  sweep never removes a copy the same daemon run made or is making, whatever its program. A prune's spawn ENOENT now says
  whether the copy was there just after. In effect on Windows only (Low copies exist only there); needs a machine daemon
  update.
