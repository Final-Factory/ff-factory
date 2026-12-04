- **The own-PR merge gate's leg check ignores stale sessions and off-request turns** (w8084, asked by lothsahn; w8073's
  review of #1922). A session a newer worker on the request superseded (a new session in its sandbox, or one whose sandbox
  was released and that stopped with no wait of its own) no longer counts as another leg, so a worker's wait on its own PR
  is refused, or cleared, as w8060 made it. A mid-turn worker counts as a leg only while the request is its current one.
  `decide_work block` asks the same leg check, so the dispatcher may block a fan-out's request on one leg's PR while another
  leg is live on it
  (mid-turn there, or holding a wait of its own); an earlier session of a handover is no second leg there (w8098). A shared
  sandbox supersedes nobody once either session was released, nor one with a wait of its own.
