- **Notices on a portal-only hub go to the All projects chat** (w11559, lothsahn). After Final Factory moved to its own cell,
  the hub still sent portal notices, timers, wakes, heartbeats, alerts, FFBox lines and remote client messages to a portal
  owner's old project chat. They now go through `homeFor` / `homeOf` (`server/orchestrators.ts`): the All projects chat on a
  portal-only hub, the project chat on a legacy hub and in a cell, as before. News of a hub request goes there even when
  the request carries no `ledger` mark. A person without the portal grant keeps the one chat they have. A test fails on a
  new `personalFor(x)` or `personalOf(x)` call that does not say which chat. Docs: multi-project.md 8.1.
