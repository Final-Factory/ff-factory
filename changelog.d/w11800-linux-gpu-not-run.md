- **The portal says when ffu main's Linux graphics card tests did not run** (w11800, for lothsahn): ffu's `ci.yml` leaves out
  `check (Linux)` on main while biscuit is offline (ffu#3942), and the run could read as an ordinary green. The CI page, the
  text scoreboard, `ci_breaks`, the daily regression brief, the trunk hold's messages and `[ffu main RED]` keep the result and
  add "Linux graphics card tests not run (biscuit offline) since <time>". Such a run never counts as a pass of that job, so it
  repairs no break seen only there, and the missing job is never a break. No new GitHub polling. Needs a portal deploy.
