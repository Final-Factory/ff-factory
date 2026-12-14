- **The spend meter no longer bills a Claude turn after an agy turn Claude's whole running total** (w9202, lothsahn: "Dispatcher
  numbers look wrong"). A session that switches engines per turn (the dispatcher on Claude and Gemini) kept one set of running
  totals, so each agy turn ($0) reset them and the next Claude turn was billed about $2,580: the dispatcher's 7-day window read
  $38,680. Each engine now keeps its own totals (spend record and the session's own cost), and a one-time repair replays the
  coordinators' transcripts and takes the double counts back out, on the requests and days the turn log recorded (a copy of
  the record is kept as `spend.json.pre-w9202`). Docs: spend.md "A session that switches engines". Tests:
  `spendEngineSwitch.test.ts`.
