- **Each daemon of one account gets its own read-log helper** (w7367). One account can run several daemons on a machine (m5:
  `com.fffactory.daemon`, `.light-tree`, `.lens-scout`), but the root helper (macOS `com.finalfactory.readlog`, Linux
  `ffw-readlog.service`) is bound to one daemon, so the others were refused and a second install overwrote the first. Now
  `com.fffactory.daemon.<x>` gets its own helper instance (macOS label `com.finalfactory.readlog.<x>` and socket
  `run/ffw-readlog-<x>.sock`; Linux unit `ffw-readlog-<x>.service` and `/run/ffw-readlog-<x>/readlog.sock`); the main daemon
  keeps today's names and ExecStart, so nothing migrates. The peer check of each helper is unchanged. The daemon reads its
  service from `root.json`, uses its own socket and names its own unit or label in the read-log messages. The installer and
  uninstaller work per instance and keep the shared helper folder until the last instance goes. `linuxReadLog.py` refuses a
  `--socket` other than `/run/ffw-readlog[-<x>]/readlog.sock`. The fenced worker's macOS profile denies the helpers' whole
  `run/` folder. Windows is unchanged. Docs: worker-fence.md ("Several daemons of one account"). Tests: `readLog.test.ts`,
  `readLogMac.test.ts`, `readLogUnit.test.ts`, `readLogDaemon.test.ts`, `linuxReadLog.py --selftest`.
