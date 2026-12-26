- **The limits of a computer that two portals share count both portals' work** (w11584, lothsahn). Where a project has the
  computer's game sandboxes, new builds now also wait behind the project's Unity start that has waited over 10 minutes for
  memory; before, only the main portal's own starts counted. Each side counts a Unity slot the other has just granted, the
  memory one Unity still grows into is no longer claimed twice, and the two no longer overwrite each other's priorities,
  work bars, closed-editor marks or person-playing hold. No limit changes ([docs/multi-project.md](../docs/multi-project.md)).
