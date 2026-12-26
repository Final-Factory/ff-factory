- **A project daemon's read fence stays on at its first start on Windows** (w11582, lothsahn). On LothDesktop
  (2026-12-26) the portal's first words made `person-play.json` and `cleanup.json` just after the No-Read-Up labels were set,
  so they inherited the closed folder's label, the probe found them refused, and the daemon took its labels off. Given-back
  files made after the label pass are now labelled right before the probe and once a minute after. The probe and the closed
  paths are unchanged; macOS and Linux did not have the fault.
