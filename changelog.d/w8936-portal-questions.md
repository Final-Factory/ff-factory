- The All projects chat now answers questions about the portal itself (w8936). A question such as "can lothsahn log in to
  Wingman?" now goes to the hub's orchestrator for an owner, even when it names another project. That orchestrator
  answers from a new read, `GET /api/access`, and starts no worker. A question that needs one project's own facts goes to
  the person's own orchestrator in that project through the new `ask_project` tool, and the answer comes back to the
  chat. A member still sees only the projects they hold and those projects' people (docs/master-view.md §12).
