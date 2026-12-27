- **Locked temp folders are opened right after the look that met them** (lothsahn's w11194): only the hourly clean-up pass did it, from
  what the daemon had seen since its start, so a daemon that is updated every hour never came to it. On LothDesktop 490 such
  folders kept every finished worker's folder with a repository. Any look for clones has them opened now, a minute at a time.
- **A clean-up pass that updates keep cutting off still comes to the closed workers' clones** (lothsahn's w11194): a resumed pass
  skipped them each time. It does those steps again once they are 30 minutes old.
