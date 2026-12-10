- **All projects has its own Dispatcher and Workers** (w8997, Ben: "i want the "all projects" to have a dispatcher and
  workers view too, its jsut the master one"). A Chat / Dispatcher / Workers switch at the top of All projects; Dispatcher
  and Workers list FF Factory's own requests (the portal's ledger) and the workers on them, on `#/portal/dispatcher` and
  `#/portal/workers`. The Final Factory tab's Dispatcher and Workers now list that project's requests and workers only. They
  reuse the project tab's components on the hub's page; desktop and phone. For logins that hold the portal. Docs:
  master-view.md §13. Tests: `ledgerScope.test.ts`, `e2e/allProjectsViews.spec.ts`.
