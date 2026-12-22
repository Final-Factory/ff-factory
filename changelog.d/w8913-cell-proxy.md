- **Project cells: the hub's proxy and the cell's identity** (w8913, stage S2a). The hub now answers
  `/p/<id>/{api,ws,live,mcp,machine}` for a project that runs as a cell: it lets in only a person granted the project
  (the same 401 or 404 for everyone else, F15), strips the browser's cookies and identity headers, signs the person,
  time, nonce and reach with the cell's secret (`<secretsDir>/cells/<id>`), checks Origin on sockets and the CSRF rules
  itself, keeps only an allowed set of response headers and content types (a cell's redirect or sign-in prompt never reaches the browser), caps and times out its calls to a cell, never proxies `/internal` or the provider, and closes a person's sockets when their
  grant goes. A portal with `cellMode` in its config is a cell: it checks every signature (peer, HMAC, 30 seconds,
  nonce, people), takes its people and settings from the hub (`PUT /internal/people`, `/internal/project`), has no login,
  password, API-key or device routes, and leaves the host-wide services off (it logs the list at start). Final Factory
  runs no cell yet, so nothing changes for it. Docs: `docs/multi-project.md` §4.2, §4.5, §4.8 and §9,
  `docs/identity.md`. Tests: `cellProxy.test.ts`.
