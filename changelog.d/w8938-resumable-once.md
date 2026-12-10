- **The machines heartbeat reads the ledger once, not four times for each computer** (w8938). Every 20 s the portal tells
  each connected daemon which of its stopped workers a request or a check-in still waits for, and which requests each is
  on (`MachineManager.pushResumable`): their temp folders and leftovers survive on that word. It worked this out again
  for every computer, four passes over the whole ledger each, the last making two Sets and several arrays for every
  request, closed ones included. The portal's stall profile of 2026-12-09, 22:13 MT, put 1.3 s of a 1.8 s block of the
  event loop there. One read now serves every computer (`resumableIndex`, `server/resumable.ts`) and makes nothing for
  the workers of closed requests that nothing waits for; a daemon's welcome uses the same read. What a daemon is sent is
  the same, byte for byte, and nothing is kept between two heartbeats. Measured on a Mac, a ledger of 9,000 requests (100
  open) and 6 computers: 10.6 ms and 64 MB allocated per heartbeat before, 0.6 ms and about 1 MB after (the portal's VM
  is slower: read it as a ratio). Bench: `scripts/bench-resumable.ts`. Tests: `resumableIndex.test.ts`.
