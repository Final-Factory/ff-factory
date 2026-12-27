- **A worker whose computer is held by an exclusive bench ticket waits for it instead of raising a question card** (w11668). The
  request shows Blocked on that ticket, the message is kept (over a portal restart too) and goes within a minute of the
  ticket's end. The same holds for a full or paused computer, a Dev Drive grow and memory pressure. A tool that was really
  refused still raises a card. Needs a portal deploy.
- **An orchestrator can close a card that only mentions "the ledger cleanup"** (w11668): `review_card` with `moot` read
  the feature's name as a question of deleting data. The cleanup's own error cards can be closed once their worker is past
  the error. A card that asks about deleting, overwriting or discarding data still goes to its person.
