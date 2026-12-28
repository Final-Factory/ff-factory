- **The spend report's lines by model and by account count the turns in the window** (w11792, lothsahn). They were each request's
  whole-life mix scaled to the window, so a request that once ran on Opus 5.5 showed Opus 5.5 today. `data/spend.json` now keeps
  spend per day by model and by account; older days are read back once from the turn log, and what no record covers is labelled an
  estimate with its dollars and days, in `spend_report` and on the Spend tab. Docs: spend.md.
