- **Waiting for an ffu slot outlives a daemon restart, a held lock and a busy computer** (w10397, lothsahn). On LothDesktop
  (2026-12-23) every daemon restart ended the slot waits running there ("the daemon dropped ffu/slot before answering"), at least
  7 workers gave up after 10 min on the slots' lock, and one lost its place in line because the place was only written by a look that got the lock.
  `ffu-slot take` now asks a restarted daemon again for what is left of its wait; the place is stamped while waiting for the lock;
  and while nothing changed, a waiter's look within 60 s repeats the last answer with no git run and, under the daemon's lease, no
  process. A lock held 30 s or more is logged with who held it. Docs: ffu-sandboxes.md.
