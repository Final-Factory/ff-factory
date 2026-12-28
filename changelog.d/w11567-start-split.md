- **Starting a project's daemon is apart from starting the worker program** (w11567, step 4 preparation): the program's signals, watchers
  and priority belong to the main daemon only. A project's daemon that shares the program names itself in the log and ends only
  itself. Nothing shares one yet; a daemon starts and stops as before.
