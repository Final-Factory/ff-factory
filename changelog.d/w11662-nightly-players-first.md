- **The nightly play tests' players get their CPU first** (w11662, lothsahn). On LothDesktop the CPU stayed about 86% busy
  through the night of 2026-12-26 and a play test ran at 2.7 heartbeats/s (floor 12), though bench quiet held builds back:
  the load is spread over Windows Defender, editors and many short processes it never pauses. While the battery holds its
  ticket, the daemon now raises that battery's own `finalfactory.exe` players to AboveNormal (Windows only); builds stay at
  Normal and no pause is longer. Its last line says how many it raised and how long other sessions' builds were paused.
