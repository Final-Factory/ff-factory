- **The kinds of player report that may start without a person are a setting** (w11586, lothsahn: "You should only
  auto-process hangs, crash reports, and desyncs (or when an operator tells you to process them)").
  `intake.ffbox.autoApprove` takes `kinds`, any of `"crash"`, `"hang"`, `"desync"`; without it all three, as before. One
  reading of the kind (`reportKind`) now serves FFBox's branches, requests and diagnoses and what Max passes on; a report
  whose kind cannot be told waits for a reviewer, and the approval note says why. A kind left out also waits under the
  crash-fix and desync PR policies and in the bug-thread coverage check. What an operator asked for goes through as
  before, and `maxPerDay` still applies. No live setting changes. Docs: intake.md. Tests: `intakeRules.test.ts`,
  `intakeFlow.test.ts`, `bugThreads.test.ts`.
