- **The CI scoreboard answers in seconds again** (w10318): `test_history ci_scoreboard` ran past its 60 s limit for ffu, because
  SQLite read all of a repository's jobs for every CI run in each of its 16 windows. Its queries now name the index they need,
  `runs` has an index on `ci_run`, and one reader thread serves the whole scoreboard. No figure changed. `server/ciScoreboardSpeed.test.ts`
  holds the figures and the query plans.
