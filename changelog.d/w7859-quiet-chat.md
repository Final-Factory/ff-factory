- **Quiet chat: a person's chat can hide routine harness turns** (w7859, lothsahn: "I really only care when you have a
  question for me or when you answer a question of mine"). `orchestrator.quietChat` (`{ "<login>": true }`, set_app_config, merged one person at a time)
  hides, in that person's own chat, a turn no person started that asks them nothing, leaves no `[for you]` message and whose
  replies are empty, a bare "-" or a bare "ok"/"noted" (a bare "Done." shows). Cards, `[needs you]`, `[for you]`, permission waits, errors, heartbeats, decision-needing
  dispatches and replies to their own messages always show; the transcript, logs and search keep every turn. "Show routine turns" in the chat's menu brings
  them back for debugging. Docs: orchestrators.md, "Quiet chat". Tests: `quietTurns.test.ts`, `appConfig.test.ts`.
