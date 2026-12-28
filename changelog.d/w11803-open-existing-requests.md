- **"I couldn't open those three requests" is no longer read as three follow-ups to file** (w11803, lothsahn). "Open" also
  means read, so a worker's report that only mentioned existing requests (w100257, 2026-12-28) sent its orchestrator a
  `[follow-ups to file]` message. "Open" with "those", "these", "above", "named" or a request id now hands up nothing,
  unless the sentence says they are to be filed; "I couldn't file those three requests" still counts
  (`unfiledFollowUpsIn` in `shared/workState.ts`). Tests: `w2969HandUp.test.ts`.
