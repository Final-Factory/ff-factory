- **A blocked request with follow-ups to file stays Blocked** (w7751, lothsahn: "Why do a bunch of blocked tasks show
  under the working category in FF portal?"). A request the dispatcher Blocked on a gate, whose worker had handed up
  follow-ups not yet filed, read "Working on <Name>'s orchestrator" and sat under the Working chip (w7744, stopped on CI
  for ff-factory PR #1861). It now reads Blocked on its gate, and the line names the follow-ups still to be filed; the
  12 h hand-up card (Waiting on input) is unchanged. w7591 itself already read Blocked on w7742 by the ledger's state at
  16:51Z; tests pin it and the between-turns bench wait (w1949). Docs: orchestrators.md (hand-ups). Tests:
  `w7751BlockedNotWorking.test.ts`.
