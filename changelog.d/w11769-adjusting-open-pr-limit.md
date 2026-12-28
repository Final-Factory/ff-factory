- **The open pull request limit can adjust itself** (w11769, lothsahn). `placement.openPrAdjust` moves a repository's
  limit by 5, at most every 3 hours, between a floor and a ceiling: up when requests are held and open pull requests merge
  quickly, down when checks wait for a runner, merges break main or pull requests pile up. Every move is logged with its
  reason, and a held request's gate says the number and why. Without fresh readings the fixed `placement.openPrLimit`
  holds. `Final-Factory/ffu` starts in `log` mode (25 to 60): the moves are logged and the fixed number stays in force.
  `on` puts it in force, `off` ends it.
