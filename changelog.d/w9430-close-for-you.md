- **close_question no longer refuses a [for you] message its person already cleared, and file_follow_ups never files a
  handed-up item twice** (w9430, lothsahn). On 2026-12-16 at 22:36 UTC lothsahn's orchestrator was told seven [for you]
  messages still waited over his message box, then every close_question on them failed: the bubble's Clear all reached
  the server after his message, which the preamble had already listed them with. Now a message the person sends inside
  the bubble's 6-second undo window sends that clear first (composer, voice mode, Waiting tab), close_question on a
  [for you] message that is no longer waiting answers "already cleared by them" or "already closed by their reply" instead
  of an error, and each bubble clear is logged. file_follow_ups re-filed w9311's item 12 as w9474 although it had been
  filed as w9394: a request's title is stored clipped to 120 characters, and the repeat check compared the full title,
  so a longer title never matched its own earlier filing. The repeat check now compares the clipped title, and the
  hand-up records which item became which request (`filedItems`), so a later call skips it whatever its title.
  file_follow_ups' `items` takes up to 100 numbers (was 10), as a request can hold several hand-ups' worth. Tests:
  orchestratorsWaits.test.ts and orchestratorsAsks.test.ts ("w9430").
