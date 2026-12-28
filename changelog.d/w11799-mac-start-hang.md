- **A daemon on a Mac no longer stops for good at its start** (w11799, lothsahn). Now and then one
  started, logged its first lines and never answered: V8's sampling profiler (`server/stallProfile.ts`, w6077) signals the main thread for each sample, and macOS loses
  a `pthread_rwlock` whose waiter gets a signal, here the one Node takes for every thread it starts. Seen as a red "Two portals
  on one computer (macOS)" job ("never came: the computer's own daemon up"). The profiler is now off on macOS for the daemon
  and the portal, so a Mac's log no longer names the functions behind a stall; `FF_STALL_PROFILE=on` runs it anyway. Windows
  and Linux keep it. The two-portal test now prints what a daemon that does not come up logged. Docs: portal-logs.md.
