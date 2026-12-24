- Clean-up (w10337): a Library seed that the pool's settings do not name, and have not for a day, is unused: new game sandboxes
  copy the main clone's Library or a ready sandbox's. daemon.json `unusedSeedMode` `warn` (the default) logs what it would free,
  `on` removes `<root>/seed/Library`, `off` does neither. On m3 it held 14.0 GB for nobody.
