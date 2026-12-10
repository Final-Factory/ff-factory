- **A machine works for other projects through child daemons** (w8913, stage S3). The admin assigns a machine to a
  project on the Projects tab, with a cap and a reserve (`PUT`/`DELETE /api/admin/projects/<id>/machines/<machine>`), and
  never to Final Factory. The project's cell issues the machine a credential over the hub's signed channel
  (`POST /internal/machine-credential`). The machine's own daemon then writes and starts a child daemon in a sibling root,
  `<parent of root>/ff-<id>`, which dials `<hub>/p/<id>`. The parent restarts a child that exits, with backoff, stops it
  with itself and on unassign (its folder stays), and starts it again after an update. A child with no hello on the new
  version within 10 minutes is reported to the admin as that project's failed rollout. Each child asks its parent over
  loopback before every worker start. The parent decides against the machine's total, each project's cap and reserve,
  its pause and an exclusive bench ticket, and a refused start goes back to the cell's queue. With no project assigned
  nothing on the machine changes. Docs: docs/multi-project.md section 5 "As built (S3)". Tests:
  machine/childDaemons.test.ts, machine/childAdmission.test.ts, server/cellMachines.test.ts, and new cases in
  server/leftovers.test.ts and server/projectsAdmin.test.ts.
