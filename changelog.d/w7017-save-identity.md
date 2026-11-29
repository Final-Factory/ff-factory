- **A sandbox save commits on a machine with no git identity** (w7017, lothsahn). On a machine with no `user.name` or
  `user.email` in any gitconfig (biscuit), saveWork's commit failed with "unable to auto-detect email address". Now a
  sandbox whose git names no name or no email commits as `FF Factory save <ff-factory-save@users.noreply.github.com>`,
  passed as `-c` on Windows, macOS and Linux alike. A configured identity is kept, and no gitconfig is changed. Slot
  rescue (w6803) already did this, and move rescue (w6998) does too. Tests: `saveWork.test.ts` (w7017).
