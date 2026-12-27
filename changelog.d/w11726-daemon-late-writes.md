- **A daemon that is shut down writes nothing more in its app folder** (w11726): `Daemon.written()` resolves once its
  threads are done there. A daemon stopped before its `handling/` thread was up still made that folder, and
  `gh-app/tokens.json` could land after the stop, so `relocate.test.ts` failed now and then with ENOTEMPTY in its clean-up.
