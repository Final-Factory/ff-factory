- **The daemon runs the pinned uv 0.13.10** (w7004 step 3b) for everything it does with uv, in one change: the Unity MCP server
  agents run (when its command is `uvx` or `uvx.exe`, the pinned `uvx` runs instead, same arguments and environment), the
  warm-up of the uv caches (Medium, sandbox and Low agents) the daily `uv cache prune` of both, and the agents' own `uv` (its folder goes on their PATH after the node, since their `uv run` shares those caches; the baseline's `uv` line probes it too, so the drift check shows it). They must move together:
  `uv cache prune` of uv 0.13.10 deletes every cache bucket of uv 0.11 and 0.12 and theirs those of 0.13.10, so a mix would
  empty the cache the agents' `uvx --offline` needs. On Windows that is `<root>\tools\uv\uv.exe` and `uvx.exe`, used only when
  the copy's stamp matches every file there (never because the folder exists); on Mac and Linux `<daemon folder>/uv-0.13.10/uv`
  and `uvx`, when both are files. The daemon decides once per start, at its first use, and says so (`uv: the pinned uv 0.13.10 at
  <path> (w7004)`, or `uv: the pinned uv is not placed here yet (<why>); keeping <the computer's uv>`); a copy placed by an update
  is used from the next start, and until then everything runs the computer's uv exactly as before, so nothing fails. The warm-up's
  w5542 check of the root now lets exactly `<root>\tools\uv\uvx.exe` through; any other uvx in the root and every `--from` a
  worker can write are still refused. Applies at the daemon's next start. Docs: worker-install.md (step 8a). Tests:
  `uvWarm.test.ts`, `sharedCaches.test.ts`, `machineUnityMcp.test.ts`, `agentUvGh.test.ts`, `baseline.test.ts`.
