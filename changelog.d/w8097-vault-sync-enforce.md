- **`fff-vm vault-sync` removes a deliberately deleted entry even when one VM entry is skipped** (w8097, lothsahn's go:
  "Go: enforce it after the test gap is closed and an independent review passes"). Until now one entry the copy from the
  VM skipped or could not fetch blocked every removal; w8078 logged, warn-only, what a narrower rule would remove. That rule
  is on now: after such a copy the sync removes exactly the entries the copy found deleted here on purpose (the last full
  sync had a file for them, the file is gone) and keeps every other one, naming them. Nothing is removed when the VM's list
  cannot be read at all, nor when no token file is found at all (unless `--prune`). Docs: vault.md 12.2. Tests:
  `deploy/vm/test/fff-vault-sync.test.sh` (now also an entry the VM lists that is skipped or not fetched, a malformed extra's
  meta, and a name re-added in the VM after its removal).
