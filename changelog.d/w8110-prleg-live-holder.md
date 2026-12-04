- **A dispatcher block on one leg's pull request needs that leg live** (w8110, asked by lothsahn; w8103's review of #1929).
  `decide_work block` on a request's own pull request is taken as a fan-out wait only while the leg that has it is live on
  the request (mid-turn there, or waiting on a gate of its own such as its CI) and another leg is live too, so a stopped
  worker's PR that nothing would merge never holds the request. An older worker's gate stays beside a new worker only when the
  dispatcher adds it with `override_gate` (`start_agent` or `decide_work link`) or in a pair run (a takeover or a move takes it off the request first); a test now shows both. The
  refusal in a fan-out names the leg to resume (counted as `prLeg` counts legs), and `currentRequestOf` reads a per-revision
  requests-by-worker index instead of scanning every request.
