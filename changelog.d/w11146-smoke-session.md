- **A slow test session no longer puts a computer back to older code** (w11146, lothsahn). After an update each computer runs a
  one-turn Claude session. It had one try of 70 s, and on 2026-12-24 BEAST, its disks 100% busy, was put back for it. A session
  that times out now gets one more try of 140 s; one that answers with an error still fails at once. The error says whether
  the session had started. Docs: worker-install.md, "The check after an update, its rollback and the second look".
- **A computer's update entry says what it runs after a rollback** (w11146, lothsahn): the undone update's "After:" lines are
  gone and the rollback's are shown. Agents FF Factory stopped itself during an update are no longer listed as ended by it.
