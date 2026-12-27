- **The CI scoreboard and `ci_breaks` wait less for the busy portal** (w10318): with its queries fast, the ffu scoreboard still took 18 to
  20 s live, because hundreds of reads each waited in turn for the portal's main thread. It now asks for all days and all breaks at
  once, and `ci_breaks` reads through one thread. No figure changed.
