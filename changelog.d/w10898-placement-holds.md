- **A leg waiting for an ffu build slot no longer blocks other work, and full drives are no longer offered** (w10898,
  lothsahn). An FFU leg queued for a computer holds the next build slot there, and an agent place only when it could start,
  so work that builds nothing starts meanwhile. The capacity ping and the ffu move offer now make start_agent's disk test, a
  ping drops an event that no longer holds, and a daemon tells its free disk also when it changes slowly. Docs:
  ffu-sandboxes.md.
