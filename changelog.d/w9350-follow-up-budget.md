- **Handed-up follow-ups no longer wait behind the filings limit, and notes are not filings** (w9350, lothsahn: "Why are
  you waiting for my message to file the bugs?" after nine FFU parity passes handed up about 140 bugs and 20 were filed).
  file_follow_ups and the hand-up card's File now count against a budget of their own, 200 between two of the person's
  messages in any kind of turn (`FOLLOW_UP_FILINGS_PER_MESSAGE`), never against `orchestrator.filingsPerMessage`; the
  201st is held for the person's next message and reaching 200 files an investigation bug. An update_work that only adds
  a note or sets a priority on the person's own request counts toward no limit. Plain request_work keeps its 20 (and a
  timer's turn its `timerFilingsPerMessage`). Docs: orchestrators.md ("Loops, limits and safety"). Tests:
  `w9350FollowUpBudget.test.ts`.
