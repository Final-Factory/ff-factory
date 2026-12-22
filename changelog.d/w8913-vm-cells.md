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
- **A cell runs none of Final Factory's CI watches** (w8913, S2c). Batch reverts, the master batch watch, the ffu
  post-merge watch, CI test history and gate tuning start on the hub only, and a cell does not install voice by itself.
  A failed cell's answer names the line in its journal that says why, and its account trusts the release in git as fff's
  does.
- **A cell's vault key comes from a drop-in** (w8913, S2c). systemd expands no `%i` in `OpenFile=`, so the template's line
  named a folder called `%i` and every cell failed to start (status 202/FDS). `fff-cell create` now writes
  `fff-cell@<id>.service.d/vault-key.conf` with the cell's own path.
