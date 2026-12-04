- **"May wait forever" no longer fires while the blocker waits on a person, and says a real dead wait once** (w8226, ben:
  w8014 was flagged six times in two hours while w8013's worker waited on Ben's Gemini key). The blocker watch's dead-wait
  check (`flagDeadWaits`) now counts a person's pending answer on the waited-on request as its wake source: its worker's
  waiting_on_person declaration, an open [needs you], the dispatcher's decide_work ask or a design question on it, an open
  ask_person card about it, or its last report's "still open:" line waiting on a person. A real dead wait is flagged once per
  blocker state (its worker and that worker's last report), kept on the waiting request (`deadWaitFlagged`) so a portal
  restart or a moved activity mark does not say it again. Tests: `blockerWatchDeadWait.test.ts`.
