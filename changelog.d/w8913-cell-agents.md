- **A project cell on the VM runs its own agents as its own account** (w8913 S2c, docs/multi-project.md 4.7): `fffctl cell
  create <id>` now also makes `fff-<id>-agent` (nologin, its own group), `/srv/fff-cell-agents/<id>`, and the units
  `fff-<id>-agent.socket`, `fff-<id>-agent@.service` (rendered from the hub's `fff-agent@.service.in`) and
  `fff-<id>-agent-views.service`. The views show the cell its own folders and the release, and nothing of `/srv/fff/data`,
  the hub's secrets or home, or another cell. `create` repairs without wiping; `archive` stops them; `fff-cell
  restart-running` repairs them for cells made earlier. The cell's portal names its socket and still runs nothing itself
  (`NoExecPaths` unchanged). In cell mode an agent that cannot start through the socket does not start at all: no
  fallback to the portal's account, and the cell's owners are alerted with the repair to run. Final Factory's own agents
  (`fff-agent@.service`, `fff-agent.socket`) behave as before; only their unit's description and environment line
  change. Needs a portal deploy.
