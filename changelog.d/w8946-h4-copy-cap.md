- **H4's copy check no longer freezes the portal** (w8946): `fffctl migrate-h4` dry-run, and apply before it stops the
  portal, copy ~17 GB of live data and split it on the copy. In the 2026-12-19 and 2026-12-21 dry runs that write filled the
  disk, the portal's event loop blocked 22 s and then 33 s, fff-health restarted it and the stop took two minutes. Those
  writes now run in a transient systemd scope capped at `H4_COPY_WRITE_MBPS` MB/s on the data disk (40 by default, 0 turns
  it off; `fffctl conf set H4_COPY_WRITE_MBPS`). The steps while the portal is stopped stay uncapped, so the downtime does
  not grow. Needs a portal deploy.
