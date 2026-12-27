- **More of the daemon's file steps run off its event loop** (w9796, follow-up to w9764). On BEAST's F: Dev Drive, with
  w9764 deployed, daemon.log's stall profiles still showed the loop held 5-26 s by the self-reboot heartbeat (`writeAlive`,
  26.4 s), the updater's job files (`selfUpdate` readJson/writeJson, 16.6 s), the Unity slot arbiter's twin read
  (`unitySlots` readJson, 5.3 s) and the Low node copy made for the slot caches, long runs and the players broker
  (`lowIntegrity` drive, 6.1-6.8 s). The heartbeat is written with fs.promises (one write at a time, temp file and rename),
  the supervisor's reboot state is read async, the updater's tick, removal, uninstall and overdue check read and write
  their files async (one tick at a time; a removal under way is waited for before an update or uninstall starts), the
  arbiter's twin reads async, and those Low node copies use the async maker. Needs a daemon deploy.
