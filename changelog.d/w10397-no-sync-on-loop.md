- **No new synchronous call on the daemon's loop, and the most frequent ones are gone from it** (w10397, lothsahn). A slow
  disk stops the whole daemon while one file call waits, each time in another function: about 16 of them on LothDesktop on
  2026-12-26, up to 32.1 s. CI and `npm run prepush` now refuse a branch that adds more `...Sync(` calls to the code the
  daemon loads than it takes away (`scripts/check-sync-calls.ts`; `// sync-ok: <why>` exempts one). The daemon reads its light
  folders and the other daemon's facts every 3 s off its loop and answers from that, also while the disk hangs; its own facts,
  the bench queue's watch file, the CI jobs' memory, the runner folders and the slot mailbox go off the loop too. Docs: ci.md.
