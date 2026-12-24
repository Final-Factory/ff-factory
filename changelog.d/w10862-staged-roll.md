- **A cell's portal is no longer down for an `npm ci` during its update** (w10862, ben). The cell updater installed and built the
  new commit beside the running portal, deleted that, and installed again with the portal stopped. It now renames the staged
  `node_modules`, `web/node_modules` and `web/dist` into place after the stop and sets the old ones aside, so a rollback is
  renames too. Each folder carries a stamp with its commit, so a heal after a death at any step ends with one commit's
  install. `npm ci` stays as the fallback when a rename fails for 30 seconds. Docs: instances.md.
