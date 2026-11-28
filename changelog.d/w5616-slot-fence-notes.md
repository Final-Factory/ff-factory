- **Slot fence warn watch** (w5616, from w6851's review of #1587): at a watched folder's top it logs at most 20 new names
  an hour, then one line saying the rest wait for the next hour; its record of logged names no longer grows for ever;
  and editor temps (`<root>/tmp/editor-<slot>`) are skipped when daemon.json `tempDir` points elsewhere.
- **Slot fence on Windows tests** (w5616, found by w6835): a folder at a watched folder's top and a file written in it
  make one warn line (Windows reports both), the write-set test expects resolved paths, and machine/slotFence.test.ts
  joins .github/windows-tests.txt so a pull request that touches it runs it on Windows.
