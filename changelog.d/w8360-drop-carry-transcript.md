- **The old transcript carry is gone** (w8360, lothsahn). `carryTranscript` (w5305) copied a resumed conversation's
  transcript from the person's `~/.claude` into the worker folder. It ran from 2026-11-23 until w5559 (2026-11-25), which
  dropped `FF_CLAUDE_LEGACY_DIR` from every agent's environment (`withoutLoginPaths`); since then it has been dead. Had it run
  again, it would have followed links a worker can plant in its own `projects/` folder. Removed with its call in
  `server/sessions.ts`, its tests and its `outsideWrites` allowance.
