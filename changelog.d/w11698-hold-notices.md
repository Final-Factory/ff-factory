- **A sleeping worker is not woken for a notice it can do nothing about** (w11698, lothsahn). A worker asleep on `wake_me` or
  `blocked_on` started a turn for each "ffu files shared with work in flight" notice, only to go back to sleep. Such a notice
  is now held on the session and goes above its next real wake, several in one block. Conflicts, holds, stops and people's
  messages still wake it at once. Held notices survive a portal restart and a refused delivery, and move to the session that
  replaces it. Docs: orchestrators.md "Notices held for a sleeping worker".
