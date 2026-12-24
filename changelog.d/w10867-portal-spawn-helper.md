- **The portal on Linux starts gh, git and its other programs from a small helper process** (w10867). Starting them held its
  main thread a mean of 6.1 s of each profiled minute (32 minutes, 2026-12-24 04:12-05:24Z). The daemon's spawn thread alone
  would have hidden most of that, not removed it: a fork stalls every thread of a big process (112 of 134 ms per start were
  left with a thread, none with a helper; 3.7 GB process, Linux). `FF_SPAWN_THREAD=off` in its environment goes back.
