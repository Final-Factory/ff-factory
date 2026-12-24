- **Four more file looks no longer stop the daemon on a slow disk** (w10397, lothsahn). On LothDesktop (2026-12-24) the look at the
  runners' hook copies held its event loop 16.4 s, the bench queue's folder 8.3 s, and the Unity memory claim 6.8 s and 5.8 s. They
  now run on threads. The bench queue is read once every 2 s for all the timers that each read it themselves.
- **A slow process list is waited for before the heavier WMI query is started** (w10397, lothsahn). LothDesktop's process helper
  passed its 15 s limit 58 times in 90 minutes while the computer was short of memory and its disk was at 100%. The limit for the
  process list is now 40 s, and the log names a time-out as one and tells of answers slower than 15 s.
