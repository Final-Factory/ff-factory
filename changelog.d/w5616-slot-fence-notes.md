- **Slot fence warn watch** (w5616, from w6851's review of #1587): at a watched folder's top it logs at most 20 new names
  an hour, then one line saying the rest wait for the next hour; its record of logged names no longer grows for ever;
  and editor temps (`<root>/tmp/editor-<slot>`) are skipped when daemon.json `tempDir` points elsewhere.
