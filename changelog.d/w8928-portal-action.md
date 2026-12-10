- **A person's own orchestrator does what their portal page does** (w8928, Ben: "everything this webapp can do, like new
  users or whatever, should be able to be done agentically"). New tool `portal_action` (a person's orchestrator, group
  `admin`): runs one of the page's own routes in the portal as that person, with the route's own checks (admin, owner),
  so it reaches only what their page reaches. Reads need no words. A change needs the person's turn or their verbatim
  words. A delete, remove, revoke, unassign or interrupt needs a turn they started. A secret they type, their browser's
  sign-in, push and microphone, and speaking as them in a chat stay their click, and the tool says why. Examples: vault
  lending to Wingman, a login's set-password link, adding a login, project grants. `server/portalAct.ts` classifies
  every changing route of `index.ts`; its test fails on a new route left out. Docs: orchestrators.md ("Doing what the
  page does"), ops-worker.md, tool-manifest.md. Tests: `portalAct.test.ts`, `e2e/portalAction.spec.ts`.
