- **A repository can have a limit on its open pull requests** (w11690, lothsahn). Automatic placement starts an unstarted
  request only while its repository is under `placement.openPrLimit`: 25 for `Final-Factory/ffu`, none for others, changed
  live with `set_app_config`. A held request is Blocked with the count and the limit, and starts by itself when there is
  room, one per place freed. Crashes, hangs, desyncs, fixes for a broken main, game work, work a started request waits on
  and requests that had a worker are never held. With no fresh count, one request starts every 15 minutes. `override_gate`
  with a person's words starts a named one anyway.
