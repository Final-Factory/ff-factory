- **Waiting cards: no stale, misassigned, duplicate or miscounted ones** (w9032; lothsahn). Four causes, and two found on
  the way:
  - A request stalled because the request it waited on stalled is Blocked on it again once that one moves (its gates are
    kept with the stall), and a person-wait its worker reported before the gate was set no longer outranks the gate. Before,
    w8486 showed "Waiting on input on Ben" after the request it waited on was resumed.
  - `update_work question_for` hands on a request whose Waiting on input is derived (unfiled hand-ups, a worker's report),
    whatever its status; the card and the Waiting on input follow the new person, and its status is left alone. Before, it was
    refused on an active request (w8829).
  - A hand-up card and its person's orchestrator's open question about it are one card. Closing or answering the question
    closes the card for 12 hours; filing or dropping the follow-ups closes the question.
  - Only a request filed with `follow_up_of` (which `file_follow_ups` sets) counts against a request's unfiled hand-ups. A
    request that only names it in `related_ids` no longer counts, so it no longer closes it by accident.
  - A person is written one way in every wait, count and filter: "ben" from a standing agent's request and "Ben" from a
    worker's line are both Ben. Before, the Dispatcher panel said 4 waited on Ben while the ledger list said 5.
  - The shown project's tab badge follows its page's live Waiting count, the same list `/api/projects` counts, as soon as
    cards close, rather than at the next minute's poll.
