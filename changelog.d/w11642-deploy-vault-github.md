- **The portal deploy, VM set-up and project set-up scripts use the vault's GitHub token first** (w11642; lothsahn: "We should
  only use GitHub from the vault"). `fff-update`, `fff-base-refresh`, `fffctl base-clone`, `update-steps.ps1`, `update-all.ts`,
  `new.ts` (new option `--vault-from`) and `setup.ts` log which login each GitHub step used, ending in `(w11642)`. When the
  vault is locked, has no token or GitHub refuses it, the step runs again with the computer's own login and the log says
  `FALLBACK` and why. A test fails on a new use of a computer's own login in these scripts. (docs/vault.md 13.10)
