- **A cancelled CI job no longer opens terminal windows on a Windows computer** (w11484, lothsahn). 204 were open on
  LothLaptop on 2026-12-25. To cancel a step GitHub's runner gives up its hidden console and never takes it back, so each
  program it started afterwards (11 in an FFU gate job) got a visible window of its own. The daemon now gives every Windows
  runner a small .NET startup library that takes the hidden console back as the cancelled step ends
  (`machine/runnerConsoleHook.ts`). It is set only after a program of that very runner started with it, and taken out again
  when it no longer does, since .NET starts nothing whose startup library is missing. Docs: self-recovery.md.
