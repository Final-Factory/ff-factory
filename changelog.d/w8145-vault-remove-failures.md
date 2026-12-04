- **`fff-vm vault-sync` says a remove the VM refuses, and retries it** (w8145, from w8128's review of #1938). A failed
  `fffctl vault remove` used to pass in silence. Now it is warned (`could not remove <name> from the VM`), the sync exits 1,
  and the name stays in `vault-synced`, so the next sync removes the entry instead of copying it back to the host. A
  `vault-synced` rewrite whose `grep` errors keeps the old file instead of emptying it. Docs: vault.md 12.2 (also the
  existing limit when a name is deleted here and re-created in the VM before a sync). Tests:
  `deploy/vm/test/fff-vault-sync.test.sh`.
