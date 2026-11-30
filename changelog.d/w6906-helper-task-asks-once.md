- **An update over the daemon's link asks for a missing Dev Drive helper task once, not on every update** (w6906; lothsahn:
  "Node on my laptop also needs admin privs to run. Is that really necessary?"). Measured on LothLaptop's update-job.log: the
  UAC prompt for "Node.js JavaScript Runtime" was the Dev Drive step installing ffsb-helper-dedup, asked in eight updates in a
  row (2026-11-19 to -22) until one was accepted; five of the declines were logged as nothing, since that launch exits 0 on a
  declined prompt. Now the helper-task step uses the strict launch (w6665), checks the task after it, and writes a declined
  or failed ask into `devdrive-asks.json` beside devdrive.json; later updates the portal asks for over the link skip that task
  and say so in the update's log. An update run at the PC, an elevated one, an install_helpers update or the installer asks
  once more; a task found installed clears its note. Nothing else changes: no daemon or agent node runs elevated, and none did.
  Needs a machine update to take effect.
