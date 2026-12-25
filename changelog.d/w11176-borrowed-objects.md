- **`ff-leftovers` keeps a folder another clone borrows its git objects from, as the daemon's clean-up does** (w11176, lothsahn).
  The hourly pass keeps such a folder, and every folder with a repository while it cannot look everywhere (w11049), but the tool
  still said DELETE. The daemon now writes its last look into the facts file, and `folders`, `check` and `remove` give the same
  KEEP and reason. A player slot's DELETE row also says when the pass empties it: untouched for 24 h, 15 min on a low disk.
