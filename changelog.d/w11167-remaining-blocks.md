- **Fewer freezes of a portal on a slow disk** (w11167, ben). In the 24 hours after the first fix the project portals on BEAST
  still froze for over 5 seconds 48 times, down from about 34 an hour to about 2. The calls behind most of those now run off the
  main thread: reading a verified deploy, the portal's own git commit at start, ending an Antigravity session, a machine's connect,
  published review files, and the look at a linked projects folder at each agent's start. Starting an agent's process still holds
  the portal while Windows is slow to start it.
