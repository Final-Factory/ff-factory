- **`ffu-slot take` saves everything a slot's last user left before it resets the checkout, and says so in one line** (w11639).
  Modified, staged and untracked files were saved already. Now also saved: commits on a detached HEAD, stashes at a change of
  hands, and edits hidden by `assume-unchanged` or `skip-worktree` (`git status` shows none of them, and `reset --hard` wrote
  over the first kind). Files in a checkout with no `.git` are moved aside instead of deleted. Each rescue is read back from the
  shared clone first, and a look or a save that fails refuses the take with the files as they were. Every take prints and logs
  (`ffu-sandboxes/take-sweep.log`) what was there and where it was saved. A free slot whose build output another open request
  comes back to is now picked last, and the taker is told when it gets one.
