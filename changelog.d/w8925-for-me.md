- **Each project answers what it holds for the signed-in person, `GET /api/for-me`** (w8925, the master view across
  projects, docs/master-view.md §4): their own orchestrator's chat with them after a seq (their messages, its messages
  that say something, the notices that need them; tools and routine turns left out), what waits on them there (the same
  list as their Waiting tab, as cards with a slimmed request), and their newest open request titles for the router.
  `POST /api/for-me/orchestrator` makes their orchestrator on first use. Both read only the caller's own things, and a
  cell answers them behind the hub's proxy under the caller's grant, so no new cross-project path exists. Needs a portal
  deploy; nothing shows it until the master view lands.
