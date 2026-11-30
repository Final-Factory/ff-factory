- **The daemon flags a boot anchor left by an earlier boot** (w7207, lothsahn; the P2 from w7206's review of game #4534).
  A boot anchor passed the old uptime test whenever the earlier boot had run for less time than this one has (power
  flapping). The daemon now flags an anchor whose last save is more than 5 s before this boot's raw start. For now this
  is warn-only, under lothsahn's lockout rule: the daemon logs it once and still takes the anchor. It also keeps the
  verdict in the file as `suspect`, so player_slots.py stops treating that anchor as this boot's.
