- **The daemon no longer stops answering while a slow drive answers one file call** (w9764, follow-up to w9737). On BEAST's
  F: Dev Drive, daemon.log's stall profiles on 2026-12-18 07:53-08:35Z showed the event loop held 5-108 s at a time:
  `realpath` in the sccache check (`pinnedSccacheReady` -> `isLink`, 20-95 s, reached through the compile cache breaker's
  `url`/`look`), an append to the read log (108.6 s) and the boot anchor's minute save (`close`, 9.7 s). The sccache check now
  runs on a thread of its own (server/sccacheReadyThread.ts), asked at most once a minute and one ask at a time; the daemon
  keeps the last answer meanwhile, and has no cache pairs until the first one (at a start: until the thread answers). The read log
  and the boot anchor's minute save write with fs.promises, in order, never on the event loop. Needs a daemon deploy.
