- **A cell the updater fails to stop is started again at once, and the commit is not blamed** (w11104, ben). On Windows a
  stop was called failed when one of the cell's processes had already exited by itself; now only a new listing of the
  processes decides. After a stop that does fail, the updater starts the old version again and waits until it answers (up to
  3 more starts), and tries the update again after an hour. Docs: instances.md.
