- **On Windows, a machine is no longer rebooted because its supervisor could not read the daemon's heartbeat for a moment** (w11685). It reads
  again for up to a second. Only a machine that opted in to rebooting itself, with a stuck daemon left behind, was at risk.
