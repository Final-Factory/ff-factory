- **A portal can no longer point a computer at another folder through a name** (w11566, lothsahn). A worker's id named the
  folder its daemon empties before each start, and a Steam job's id one it deletes; both were used as sent, so a hostile or
  broken project portal could have emptied a folder elsewhere on a connected computer. Found by reading, not seen happening.
  Every worker id, sandbox name, job id, content hash, branch and folder in a portal's message is now checked as it arrives, and
  a run's folders again with their links followed. A bad value is refused with its reason, logged, and nothing is touched. It has
  no setting. Docs: multi-project.md 3.2.
