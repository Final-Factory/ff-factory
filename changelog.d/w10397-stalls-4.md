- **Six more file looks no longer stop the daemon on a slow disk** (w10397, lothsahn). On LothDesktop (2026-12-25) the look for
  slot caches to remove held its event loop 62.9 s, the CI runners' hook copies 18.2 s, their folders and names 17.8 s, their
  start file 16.8 s, the list of processes a benchmark suspended 11.7 s, and the last use of a stopped worker's clone 5.8 s. They
  now run on threads. Right before a slot cache is removed the daemon asks again who uses it, as before.
