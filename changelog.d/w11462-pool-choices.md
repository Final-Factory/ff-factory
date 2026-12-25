- **An orchestrator no longer undoes the account pool you just chose** (w11462): the Settings page, `set_pool` and the log
  now share one list of choices with the same names (Portal pool, Use my own accounts first, another person's pool, a pinned
  account), and the tool refuses the word "self", which it called "their own" while it set the portal pool. A pool, model list
  or heartbeat you set on your Settings page stays until you type, after setting it, that you want another; a click on an
  older card does not count. The tools answer with the old value, who set it and when, a new read-only tool
  `account_settings` shows the same, and the log names the page or tool behind each change with the value before it. What is
  stored, and where work runs, is unchanged.
