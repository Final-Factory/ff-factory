- **A computer's update result is true, and its rollback over the link works** (w11146, lothsahn). BEAST's update of 2026-12-24
  was recorded as failed, not put back, while it ran the new code and was healthy. `claude --version` now gets 30 s and then
  60 s (it was 15 s, once); only a time-out is tried again, and the error says "timed out after N s" with the program's own
  words. A rollback, over the daemon's link or ssh, may name only the last commit the machine passed its check on, which the
  portal records itself. A check that a portal restart cut short is made again. A rollback that cannot run says why. A machine whose check and rollback both failed is looked at again
  after 5, 10 and 20 minutes, and recorded as updated once it passes. Job logs over 12,000 characters keep their summary lines
  (agent tool and plugin versions). Docs: worker-install.md, "The check after an update, its rollback and the second look".
