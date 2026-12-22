- **spend_report shows Gemini (agy) use, per request and per sign-in** (w9202, lothsahn). agy reports no token counts and $0,
  so every agy turn used to read 0 tokens. Each agy turn is now counted with proxies, labelled as such: turns, their wall time
  and the context they ended with, by request, day and sign-in. The sign-in is shown with its last `agy usage` quota reading,
  and agy turns from before the change are read once from the transcripts. Docs: spend.md "Gemini (agy) use". Tests:
  `spendGemini.test.ts`.
