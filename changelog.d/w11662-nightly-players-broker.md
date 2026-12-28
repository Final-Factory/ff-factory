- **The nightly play tests' players really do get their CPU first now** (w11662, lothsahn). In its first night (2026-12-28,
  LothDesktop) the daemon raised none of them: it looked for players below the battery's own process, but the players broker
  starts them through a launcher that exits. It now knows them by the sandbox's player slot, and its last line of the night
  says how many of the players it saw it raised, so a night that raises none is plain to see.
