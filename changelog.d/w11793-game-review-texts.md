- **Workers are told that an FF1 game change needs a yes** (w11793, w100240): the worker prompt, the nightly, FFBox and
  delegated briefs no longer tell a worker to fix any FF1 bug it finds. Crashes, hangs, stalls and desyncs are still fixed
  at once; anything else is handed up as a brief. An intake worker asks for the yes with `DESIGN-QUESTION: game change:
  ...`, which becomes an approval that starts the fix. A nightly failure the lab itself reports as a crash, hang or desync
  passes the merge check. See docs/game-review.md, "What workers are told".
