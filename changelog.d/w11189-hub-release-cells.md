- **The hub no longer asks a project portal on its own server to update itself** (w11189, ben). Legal runs the hub's own
  release and is restarted onto the new one after every verified deploy, so the update call could only fail ("updater not
  found") and logged a false failure each time. The hub now reads that such a cell came back on the hub's commit and logs one
  line saying so, or what it last answered. Portals with their own updater (BEAST's) are called as before. Docs:
  multi-project.md 4.7, instances.md.
