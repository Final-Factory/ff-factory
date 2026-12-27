- **FFBox can hand players' crash, hang and desync reports to FF Factory undiagnosed, for Final Factory and Final Factory
  Universe alike** (w10217; lothsahn: "we should look to hand reports to the portal like we do with discord bugs").
  `POST /api/intake/ffbox` takes `source: "report"`: one urgent request per cause, approved at once, with its game's repository,
  branches and instructions. A repeat joins the open request, a cause fixed after the build is linked, a planted test files
  nothing, and each game has its own daily cap (`intake.ffbox.reports`, on, 10 a day).
- **`ffbox_activity` shows and filters reports by game** (w10217): `game` on reports, intake and signatures. Final Factory
  Universe's reports were missing from all three.
