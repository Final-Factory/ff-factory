- **A portal already running on another computer joins the hub as one of its projects, data in place** (w8913, stage S5a).
  On the Projects view the admin adds it with its address and the machine it runs on; the hub sends that machine's daemon
  the project's secret over its own link (`cell_secret`, written to `<worker root>/secrets/cells/<project>/hub-secret`),
  so nobody copies a secret. `scripts/instance/to-cell.ts` switches the instance to a cell (config kept as
  `config.json.pre-cell`; `--undo` puts it and its logins back). Before the hub's people replace an instance's logins it
  keeps them in `data/users.pre-cell.json`, and the hub brings them in within a minute (or from "Bring in its logins"):
  each new name gets that one project with the password it had; a name the hub has already is left exactly as it is.
  Docs: docs/multi-project.md §4.6 and §9.1 "As built (S5a)". Tests: server/w8913RemoteCells.test.ts.
