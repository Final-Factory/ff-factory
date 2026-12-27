- **Fetching several FFBox reports in a row no longer dead-ends in `busy`** (w11158, lothsahn). FFBox kept each sent copy for
  five minutes and holds at most eight, so the ninth `fetch_ffbox_report` in five minutes was refused with no reason. A fetch
  of a report, a Discord thread's files or a diagnosis file now waits a busy FFBox out for up to 200 s (45 s for an
  orchestrator's `ffbox_activity`), then says why and when to ask again. FFBox removes a sent copy at once (ffbox #115); its
  caps are unchanged. Docs: ffbox.md.
