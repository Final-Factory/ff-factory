- **Live kernel dumps (w9528): the automatic update after a deploy raises no administrator prompt.** The update every Windows
  computer runs by itself over the daemon's link only reports that w9489's `ffsb-helper-livedumps` task or its
  `LiveKernelReportsPath` is still there; it changes no Windows setting. An update a person asks for takes them away: from an
  administrator's ssh session with no prompt, or at the PC with one. Test: devdrive.test.ts.
