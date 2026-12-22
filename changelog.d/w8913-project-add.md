- **`fffctl project add-remote`: the ops worker adds a portal on another computer as a project, no Settings click** (w8913).
  `fffctl project add-remote ID --name NAME --url http://HOST:PORT --machine MACHINE --by ben` hands the running hub the
  same add as Settings > Projects & People's "It is a portal already running on another computer": the hub records the
  remote cell, sends that machine's daemon the cell secret and asks the cell's `/api/health` over the tailnet, so the
  command also proves the hub reaches it (exit 1 when it does not). Run again with the same values it adds nothing and
  checks again. `fffctl project list` shows the projects. The ops worker may run both (`fff-ops-priv project`).
  Docs: docs/multi-project.md §9.1, docs/ops-worker.md. Tests: server/w8913ProjectAdd.test.ts.
