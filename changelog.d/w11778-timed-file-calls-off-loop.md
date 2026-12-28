- **A slow disk no longer freezes a project's daemon in its timed file work** (w11778, lothsahn). On BEAST one look at the Unity slots
  held Wingman's daemon for 37 s: under the worker fence every changing file call asks where its path really is, and that answer waited
  on the disk. The Unity slots look, the memory claims, the heavy work bar, the 30 s worker notes, the usage sample, log upkeep, the
  clean-up's caches, the disk usage result and an agent host's heartbeat now make those calls off the event loop. The fence's checks are
  unchanged.
