- **No machine reboots itself unless it opts in** (w8513; lothsahn: "never reboot LothDesktop or BEAST"). On 2026-12-05 at
  23:49:42Z BEAST's supervisor (`run-daemon.ps1`, w6792) rebooted BEAST after a daemon the freeze watch killed stayed stuck
  mid-exit for 15 minutes. The supervisor now reboots only a machine whose daemon folder holds `supervisor-may-reboot`,
  which no install or update writes; elsewhere the stuck episode is logged and the machine's panel shows it not eligible
  ("has not opted in"), while the daemon is still ended and restarted as a process. `Reboot-Now` and `Nt-Now` read the file
  too. The privileged helper's `ffsb-helper-reboot` task is no longer installed by default (an install with the defaults
  removes it) and refuses without `%ProgramData%\ffsb-helpers\may-reboot`. macOS and Linux had and have no reboot path.
  Takes effect at each machine's next update that rewrites `run-daemon.ps1`; the helper change at the next run of
  `install-privileged-helpers.ps1` (administrator). Tests: `supervisorWinReboot.test.ts` (real PowerShell, live switch on,
  every other guard passed: no reboot without the opt-in), `noReboot.test.ts`.
