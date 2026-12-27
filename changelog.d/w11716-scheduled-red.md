- **A scheduled workflow that stays red files a request** (w11716, lothsahn). A schedule's run on a trunk belongs to no pull
  request, so nobody was told: ff-factory's daily Windows suite was red for ten days, the last run without running a test. The
  portal now reads the scheduled runs of ff-factory, ffu and FinalFactory every 15 minutes (`server/scheduledRuns.ts`), and two
  red ones in a row file one high priority request with the first and newest red run and what failed; no second one while it is
  open, and a note on it once the workflow is green again. Cancelled runs are ignored; a green Windows run that counted no
  test is red. Needs a portal deploy. Docs: ci.md.
