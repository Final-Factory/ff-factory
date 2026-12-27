- Clean-up (w10337): a Library seed that the pool's settings do not name is unused: new game sandboxes copy the main clone's Library
  or a ready sandbox's. It is removed after a day, or after an hour while the disk is low. daemon.json `unusedSeedMode`: `on` (the
  default) removes `<root>/seed/Library`, `warn` only logs what it would free, `off` does neither. On m3 it held 14.0 GB for nobody.
