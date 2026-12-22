- **A portal turned into a project's cell sends its daemons to the hub, and an update no longer fights a cell's refusal**
  (w8913). `to-cell.ts --hub-url <hub>` files the restart request that relocates the instance's connected daemons to
  `<hub>/p/<project>` (relocate now takes that URL), and `--undo --portal-url` sends them back. A cell's refusal says
  "not from the hub" in the socket's answer and the daemon's log; the updater reads it as a wrong `portalUrl`, stops
  waiting at once and puts no old code back (Light Tree's update of 2026-12-09 waited 40 minutes, then put the old code
  back, and the daemon was still refused).
