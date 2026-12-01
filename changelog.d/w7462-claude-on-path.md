- **A plain `claude` in an agent's shell is the pinned one** (w7462, every OS): the daemon puts the pinned claude's folder
  (the Agent SDK's binary package) on the agents' PATH front, ahead of the profile's npm and `~/.local/bin` folders, so
  plugin scripts and `claude -p` run the same 2.1.323 the agents do, not the profile's self-updating copy. Only when that
  folder holds claude and its package's metadata; a missing pin, `pinnedClaude: "off"` or a folder with anything else
  leaves PATH as it was, and the daemon's log says why. Tests: `pinnedClaudeEverywhere.test.ts`, `beastMachine.test.ts`.
