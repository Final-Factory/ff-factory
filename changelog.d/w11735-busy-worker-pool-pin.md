- **A busy worker no longer gets stuck when the Account pool setting is pinned to an account of the other kind** (w11735). A
  message to a Claude worker that was mid-turn or had a background task, sent after its person pinned a Google account (or the
  other way round), was refused again and again for want of an account. It now reaches the running process, and the worker
  goes on on the pinned kind of account at its next message, in a new conversation with its hand-over. A worker whose model a
  person named stays on it and waits. The request shows as Blocked with the true reason: the pinned account is of the other
  kind, not missing from the vault.
