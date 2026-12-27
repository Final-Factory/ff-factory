- **A project's portal no longer dies of a memory cap that is too small, and the owners hear when one is down** (w11540; Final
  Factory's own portal ran out of memory after its move). Its cap is sized from its data and from what the hub and the other
  projects need, in place of a fixed 1.5 GB; when the server runs short of memory the hub is the last thing the system ends. A
  chat whose Claude Code record is over 128 MB is cut to its last two compactions before it resumes (the whole record is kept
  30 days). The move watches the new portal for 2 minutes before the hub starts again, and for 5 after, before it says
  complete. A project's portal that has not answered for 3 minutes is told to the owners once, with the cause, on the server and
  on other computers; on the server it is started again by itself, with longer and longer waits and only while there is
  memory for it. A portal that never ran for 10 minutes is started again five times at most, each time with its memory sized
  anew, and the notice gives the true time it stopped and the tries made. Its cap may now pass 3 GB where the server has
  room, and a higher one a person set by hand is kept. A portal that is stopped and started again every few minutes counts as
  down, though it answers in between: the owners are told, and its cap is sized anew. Needs a portal deploy.
