- **Starting an agent no longer stops the daemon on a slow disk** (w10397, lothsahn). On LothDesktop one start held its event loop
  for 42.4 s (2026-12-23), checking where the agent's folders, its own Git and its build slots' ports really are. Those checks now
  run on the file-check thread before the start. What is asked of the agent meanwhile (a message, an interrupt, a stop) is given to
  it once it has started.
