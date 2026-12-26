- **Requests FF Factory files itself show in All projects** (w11560): on a hub whose Final Factory runs in its own cell,
  pair runs, folder saves and other requests the harness files carried no `ledger: "portal"`, so the work page and the All
  projects chat's `list_work` left them out. The hub's `Store` now marks every request as it is saved, and those already in
  `work.json` as it loads. A hub that still serves Final Factory itself, and every cell, are unchanged. Docs:
  multi-project.md. Tests: `w11560PortalMark.test.ts`.
