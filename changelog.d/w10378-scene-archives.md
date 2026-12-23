- **A low clean-up pass says which old Unity scene archives a sandbox could give back** (w10378): every player build that
  changes the scenes leaves one more 120-165 MB archive in `Library/EntitySceneBundles/ContentArchives`, and nothing removed
  the old ones (19.1 GB in one of biscuit's sandboxes). The new rule `sandbox-lib-scene-archives` picks only archives the
  sandbox's last build does not name in its own record, only while space is low, oldest first. Warn-first: it measures and
  logs them; `machines.cleanup.staleOutput.sceneArchives` set to `on` removes them, `off` stops the look.
