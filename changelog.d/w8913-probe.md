- **`fffctl user probe`: check what a role reaches on the live portal, with no password leaving the VM** (w8913).
  `fffctl user probe --projects final-factory --by ben` makes a throwaway member login holding those projects, signs it
  in at the running portal, checks its tabs, the hub's own pages and every other project's pages through the hub (let in
  with the grant, 404 without), prints a PASS or FAIL line per check and deletes the login whatever happened. The ops
  worker may run it (`fff-ops-priv user probe`). `fffctl user delete` still exits 1 when the portal gives no answer.
  Docs: docs/multi-project.md §12. Tests: server/w8913Probe.test.ts.
