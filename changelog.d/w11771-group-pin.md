- **A pin on one request of a confirmed group pins the whole group** (w11771), and `decide_work` says so, or refuses and
  changes nothing when another member cannot run on that computer. Before, the pinned request was dropped from its group.
