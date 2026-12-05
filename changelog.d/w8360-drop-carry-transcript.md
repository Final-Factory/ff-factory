- **The old transcript carry is gone** (w8360, lothsahn). `carryTranscript` (w5305) copied a resumed conversation's
  transcript from the person's `~/.claude` into the worker folder, but only when the agent's environment carried
  `FF_CLAUDE_LEGACY_DIR`, which `withoutLoginPaths` has dropped from every agent since w5559, so it never ran. Had it run, it
  would have followed links a worker can plant in its own `projects/` folder. Removed with its call in `server/sessions.ts`
  and its tests; `cliTranscriptPath` still finds a transcript in either folder.
