- **A folder the clean-up's new rules let go is freed at the first pass after the update** (w10985): the daemon remembers for 6 hours
  that a repository holds unpushed work, and an update that changed the rules still answered from that memory, so a closed worker's
  folder on m3 stayed with a reason that no longer held. What is remembered now carries the rules it was judged by; an update that
  changes them judges every remembered repository again, once.
