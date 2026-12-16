- **Workers no longer fail to resume with "No conversation found with session ID"** (w9304, for lothsahn). The cause,
  measured in the portal journal: the default-model move (w8703) took workers that ran on gemini-4-neon (agy) back to opus
  at their next start with their agy conversation id kept, and Claude Code was started with `--resume` on that id (worker
  38d24dd1 moved at 18:11:07Z and failed at 18:11:11Z on 2026-12-16; nine such moves since 2026-12-14). The move no longer
  crosses engines while a worker has a conversation. Any conversation still found lost now starts again by itself: the
  worker's process drops the id, and the portal starts it in a new conversation in the same session and sandbox, with a
  hand-off from its transcript (what it last said, the tools it last used) and the messages it had not answered. Loop
  guard: once an hour per worker, never twice for one id; past it the failure goes to the dispatcher as before. Applies
  after a portal deploy and each machine's daemon update. Docs: agy-runtime.md. Tests: `w9304LostConversation.test.ts`.
