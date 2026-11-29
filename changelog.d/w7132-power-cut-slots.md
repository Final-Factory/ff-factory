- **A power cut no longer blocks timed runs for 12 h** (w7132, lothsahn; found in w7120 on lothlaptop). Player-slot
  leases, bench tickets and long-run records written before the machine's last boot count as dead, though a reused pid
  answers EPERM (the boot is the earliest seen in this boot, kept in `daemon/boot-anchor.json`, so a clock set forward frees
  nothing live). A slot filled before the boot, or one whose files fail the launch check (a power cut's zeroed files),
  is laid out again from the build cache instead of refusing the leg. Docs: machines.md ("A power cut leaves nothing that
  holds a slot or the bench"). Tests: `w7132BootStale.test.ts`.
