- **The two rules for a connected project can be set from the portal, one project and one computer at a time** (w11556,
  lothsahn: "If machines differ, it should be a setting you can change"). `ops_worker machine_update` takes `project_rules`, such as
  `demo:fence=on+github=warn`, and merges it into that computer's `childRuleModes`; nothing else moves, and the update's report
  reads it back from `daemon.json`. A rule can now also be `off`: neither enforced nor logged. Windows, macOS and Linux. See
  docs/multi-project.md §3.2.
