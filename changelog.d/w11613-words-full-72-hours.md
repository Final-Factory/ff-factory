- **An orchestrator's quoted `words` are looked for in the full 72 hours of its chat** (w11613): the check read only the
  chat's last 4,000 events, so in a busy chat a person's message of 16 hours ago was refused as "not in any message of
  the last 72 hours". It now reads back by time (`Store.personMessagesBack`). What counts is unchanged: only the
  person's own messages, never relayed or harness text.
