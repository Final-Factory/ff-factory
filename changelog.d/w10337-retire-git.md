- **A git clone or worktree made inside an FFU slot is no longer deleted unasked when the slot is retired or released** (w10337,
  lothsahn): a slot above the computer's count stays while one lies in it, and with `ffuCacheShare` on a released target that
  holds one is left to the clean-up, which asks git about unsaved work.
