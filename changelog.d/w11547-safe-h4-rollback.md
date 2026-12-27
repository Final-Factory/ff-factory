- **Going back from Final Factory's own portal no longer loses data** (w11547, lothsahn). `fffctl migrate-h4 rollback` joined
  the two portals by overwriting: of two requests filed under one id only one stayed, and the cell's spend, colliding reports
  and changes to shared files were dropped. The join (`server/h4Join.ts`) now compares each side with the split's backup, gives
  the cell's colliding requests and reports new numbers with their links, keeps every file it replaces, refuses without
  changing anything when it cannot join safely, and can be killed at any point and run again. New: `fffctl migrate-h4
  rehearse-rollback` tries it on copies while both portals run, and the rollback itself does that first. Runbook:
  docs/multi-project.md. No rollback was run.
