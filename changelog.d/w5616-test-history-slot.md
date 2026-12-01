- **The test-history spool becomes each slot's own folder** (w5616): the daemon gives each sandbox agent and each sandbox's
  Unity editor `FF_TEST_HISTORY_DIR=<root>/test-history/<sandbox>` and makes that folder; its spool reads the top
  `test-history/` as before and now every sandbox subfolder too (the folder's name is the run's sandbox), and deletes a file
  there once the portal keeps it. The game repo's recorder prefers the variable in a separate change; until both land the
  shared folder keeps working. A fenced Windows editor keeps the variable (`editorEnv.ts`). `slotWriteSet` always holds
  `test-history/<sandbox>`, and the warn watch no longer logs a slot's own subfolder. The shell-groups subfolder (and this
  one) is made by `ensureOwnDir`, which replaces a symlink, junction or file a worker planted there with a real folder
  (review P3 on #1807). Needs a daemon update.
