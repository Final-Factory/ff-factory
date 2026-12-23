- **CI-first no longer starves agents' live FFU servers and clients on LothDesktop** (w10355, lothsahn). `ffu-server`,
  `ffu-bots` and `ffu` as a server, window or connected client keep their priority beside a CI job, as game players do.
  Together they may use 6 of the 16 threads; over that the heaviest are lowered, servers last, so CI keeps its share.
  Offline renders, headless runs and cargo tests' servers are lowered as before.
- **Throttle notices say more** (w10355). A worker is told how many of its processes were lowered or suspended, with game
  servers named first, how long they were, and when a live game process is raised.
