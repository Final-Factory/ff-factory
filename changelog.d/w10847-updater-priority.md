- **Project portals can update while a computer is busy** (w10847): on Windows the instance updater
  (`scripts/instance/update-all.ts`) raises itself to Normal CPU, I/O and memory priority before its first git or npm, which
  inherit it, and logs the values before and after; a raise that fails is logged and the pass goes on. New registrations
  of its task get `-Priority 4`. Before, it could run at a scheduled task's low default, and on BEAST under CI load an
  `npm ci` that takes 7-15 s hit its 20-minute limit.
