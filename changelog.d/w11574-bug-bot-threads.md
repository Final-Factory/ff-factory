- **The hourly bug-thread check sees reports sent from inside the game** (w11574, lothsahn). It left out every thread a
  bot had opened, and the game's own reporter posts through one ("Bug Bot"), so a crash, hang or desync sent from the game
  was never filed and never counted. Those are now read like a player's own post: a crash, hang or desync goes ahead under
  the same caps, the rest is listed as left for lothsahn. The log line says when a thread is left out or could not be read.
