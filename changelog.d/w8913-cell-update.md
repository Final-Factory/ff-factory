- **A worker install whose daemon dials its project through the hub updates again** (w8913). Once an instance is a cell,
  its daemon's portal address is `https://<hub>/p/<project>`. The updater refused that address ("no path") and asked the
  project's `/api/health`, which needs a person's login at the hub, so every update of such a daemon would have stopped
  at "Not updating". It now accepts `<hub>/p/<project>` and reads the commit from the hub's own `/api/health`: the cells
  run the hub's release. Tests: scripts/worker-install.test.ts.
