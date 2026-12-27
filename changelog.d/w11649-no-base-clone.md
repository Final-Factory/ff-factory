- **The main portal can do without its clone of the game repo** (w11649, asked by lothsahn): `fffctl base-clone check` shows
  read-only whether anything exists only in `/srv/fff/base`; `save` keeps it, `remove` empties that one folder (4.8 GB)
  and refuses on any doubt, `restore` clones it again. The folder stays, so every chat resumes with its history. The
  portal then says it has no clone instead of raising an alert. Nothing is removed until a person says so.
