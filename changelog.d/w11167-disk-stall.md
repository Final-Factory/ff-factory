- **A portal keeps answering while its disk hangs** (w11167, ben). On BEAST one file save took 90 seconds, and the project
  portals answered no page and no chat until it ended. The hub and the project portals now save on a thread of their own, in
  order, and a stop still waits for every save. A change made from the command line (a login taken away, a token) shows within
  about a second; a new login or password can sign in at once. Docs: docs/self-recovery.md, section 6.
