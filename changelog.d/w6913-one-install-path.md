- **One install path on Windows: every update makes the helpers an install makes, and the agent node's rule is always
  tailnet only** (w6913, lothsahn: "THere should be one installer that does all the things and it just works"). A normal
  update now takes the installer's firewall and key steps whatever root.json remembers, so a PC that joined without them
  (`join.ps1 -NoSsh`, a declined prompt) gets them on its next update; the joins no longer pass `-NoSsh`, and the portal's
  key goes only where an sshd already answers (none is turned on). An update over the daemon's link asks for one
  administrator prompt on the PC's desktop only when something was read as off; a declined one is remembered in
  `<root>/helper-heal.json`, shown on the machine's card and not asked again until something new is missing.
  `machine_update helper_heal warn|off` turns the heal off remotely (on is the default). `install_helpers` is removed.
  The agent node's firewall rule is made tailnet only by every install, update and repair (lothsahn: "Close it to
  tailscale on all workers now"); `-AgentNodeAnyAddress` is gone. With w6948's enforce stage, the same update also narrows
  player-slot and editor rules still open to any address; on a `warn` or `off` machine an open one holds the rebuild.
