- **A timed run whose computer went down under its legs is no longer sent again when that computer comes back** (w7026).
  LothLaptop powered off hard three times on 2026-11-29 (Kernel-Power 41, bugcheck 0, no power button, no WHEA or thermal
  events, on AC). Each time, timed run tr_35fbf3aa1f's iGPU leg (`-force-device-index 1`) was starting, and each power-on's
  hello sent the same run again. That is why it "only shuts off when I unpause the worker". The daemon's hello now carries
  `bootedAt` (from `os.uptime()`, every OS). A running run whose computer booted after the run's last report is failed
  with a note to its requests, not resent. A daemon restart on a computer that stayed up still resends it. Test:
  `server/w7026TimedRunMachineDown.test.ts`.
