- **An old FFU crash that a newer build sends links to the request that fixed it** (w11159, lothsahn). FFU builds from
  before ffu PR #3151 stamp a report with the sender's commit, so six reports of a crash already fixed were filed as
  regressions on 2026-12-23. A hand-off may now carry `crashedAt` when the crashed build's own commit is unknown: a fix
  merged after the crash covers it. A build that names its commit is judged as before, so a real regression still files.
  Docs: intake.md, ffbox-connector-contract.md.
