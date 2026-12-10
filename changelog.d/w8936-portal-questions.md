- The All projects chat now answers questions about the portal itself (w8936). A question such as "can lothsahn log in to
  Wingman?" now goes to the hub's orchestrator for an owner, even when it names another project. That orchestrator
  answers from a new read, `GET /api/access`, and starts no worker. A question that needs one project's own facts goes to
  the person's own orchestrator in that project through the new `ask_project` tool, and the answer comes back to the
  chat. A member still sees only the projects they hold and those projects' people (docs/master-view.md §12).
- Messages about setting up the portal (accounts, subscriptions, sign-ins, settings, models, machines, people) now go
  straight to the hub's orchestrator in the All projects chat, with no "Which project?" panel (w8936). When the panel
  still shows, it offers "All projects (the portal)", marked recommended when the router leans that way. No project is
  highlighted as the default, and the reason and the whole message wrap instead of being cut off.
