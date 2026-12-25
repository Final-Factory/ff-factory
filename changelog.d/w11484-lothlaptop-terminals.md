- **The 206 Windows Terminal windows left open on LothLaptop are closed, once** (w11484, lothsahn). lothsahn said these windows
  may be closed, their own two included. The daemon there ends that one process, matched by pid, name and start time, and
  only while it holds no more than those 206 windows (`machine/terminalOneTimeEnd.ts`). No other terminal is touched, and
  this is no standing rule.
