- **Project cells on the VM** (w8913, stage S2c). `fffctl cell create|archive|list|status|apply` (deploy/vm/guest/fff-cell)
  makes each project's portal its own account `fff-<id>`, folder `/srv/fff/projects/<id>` (0700), vault key
  (`/etc/fff/cells/<id>/vault.key`) and unit `fff-cell@<id>.service`, which sees only the release and its own folder and
  gives up after 5 crashes in 10 minutes. The hub asks for a cell by writing `data/cell-requests/<id>.json`;
  `fff-cell-apply.path` acts on it as root and answers in `data/cell-results/<id>.json`. A cell runs no agents yet: it
  cannot execute anything under `/srv` or `/tmp`, and there is no fallback to its own account. After a deploy is verified
  the running cells restart onto the new release one at a time; a cell's failure never fails the hub. Backups include
  `projects`, and the restore drill checks one cell. Docs: docs/multi-project.md 4.7 "As built (S2c)", deploy/vm/RUNBOOK.md
  section 11. Tests: deploy/vm/test/fff-units.test.sh (the cell units), ci-vm-e2e.sh (a cell made, refused and archived
  through request files), server/opsFffctlForms.test.ts (`cell list` and `cell status` are the ops worker's).
