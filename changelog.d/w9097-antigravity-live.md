- **Antigravity sign-ins update live on open pages, as the Claude accounts do** (w9097, lothsahn: "Please make Antigravity
  work like Claude"). The portal pushes an `antigravity` /ws event whenever a sign-in's check ends (at start, on its poll, on
  Refresh usage) or a sign-in or an agent on one comes or goes, so a page no longer stays on "not fetched yet" until a reload.
  A sign-in's quota is read as often as the Claude accounts (`usagePollMinutes`, default 15; it was daily), a Refresh usage
  during a check runs after it instead of being dropped, sessions on a sign-in name it like a Claude account, the
  orchestrator's usage lines list the sign-ins, and the vault page's "Check now" shows the result without a reload.
  Docs: vault.md section 16. Tests: agyAccounts.test.ts, usage.test.ts, e2e/meters.spec.ts.
