- **`fff-vm vault-sync` takes the Steam build-account entry again** (w8078, lothsahn: "one entry the host can't parse
  (lothsahn-steam) blocks every removal"). The FFBox host's shape check for the VM's vault listing knew only roles
  `workers,standing` and kinds `claude|github|env`; since w5551 a Steam entry has role `releases`, and the portal has kind
  `gemini`. Both are accepted now (copied to `vault-extra/`, put back into a rebuilt VM), so the copy no longer fails and a
  deliberate removal such as vault-ben-2 goes through. The check still refuses `../`, `;` and spaces, and its warning now
  names the field that failed (never a value). While any entry is still skipped, nothing is removed as before; the sync now
  also logs, warn-only, which entries a narrower rule would remove (only those deleted here on purpose). Docs: vault.md 12.2.
  Tests: `deploy/vm/test/fff-vault-sync.test.sh`.
