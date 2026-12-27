- **More single file calls no longer hold the daemon** (w11127, lothsahn). After PR #2706 BEAST's log still showed one small
  file call at a time holding the daemon's event loop for 5 to 43 s, now at any time of the day and not only after a restart.
  The ones it named run off the loop: the folder checks of the sandboxes' cache clones (43.4 s; the same checks, whole on the
  start-check thread), the ffu slot count (28.5 s), the place of an agent host's last signal (23.3 s; still written before
  anything else for a host without a key, whose repeats the portal could not drop), a fetch's scratch folder (18.2 s), the
  commits GitHub proved (13.0 s), Max's event file (12.7 s), the Unity slot calls (11.7 s; the calls for one id go one after
  the other), the machine config's look each minute, and the disk line's folder. Docs: machines.md.
