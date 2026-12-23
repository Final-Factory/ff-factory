- **A git write in an ffu slot another session holds is refused before git runs** (w9993, lothsahn). On beast a former
  holder's `cd <slot>/ffu && git checkout -q --detach origin/main` was refused by the slot's reference-transaction hook only
  after git had rewritten the holder's files and index (225 files, mid ci_local), since git has no pre-checkout hook. The
  PreToolUse guard (`server/ffuSlotGitGuard.ts`) now refuses a non-holder's checkout, switch, reset, restore, stash, clean and
  every other non-read-only git command in a held or released slot, followed through cwd, `cd`, `git -C`, `--git-dir` and
  `--work-tree` in Windows and Git Bash spellings. Read-only git (status, log, diff, show, fetch) and the holder are unaffected;
  config `ffuSlotFence` "warn" turns it off. Docs: ffu-sandboxes.md.
