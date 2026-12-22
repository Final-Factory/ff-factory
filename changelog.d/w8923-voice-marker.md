- **Dictated chat messages are marked for the orchestrator** (w8923, ben: "indicate at the top of the message that it is
  voice, so that Claude knows I'm using my voice"). A message you dictate with the page's mic, even in part, reaches the
  agent as `[voice: transcribed from speech; expect misheard words and names]` after the sender line, and the chat shows
  a mic tag on it. Every agent's brief says to read such a message for intent and map misheard names to the known
  requests, people and machines. The keyboard's own dictation (iOS, macOS) cannot be detected, so it is not marked.
  Docs: voice.md ("Voice-marked messages"). Tests: `voiceMarker.test.ts`, `e2e/voiceMarker.spec.ts`.
