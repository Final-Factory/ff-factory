- **Fewer failed tool calls** (w7018; lothsahn: "fix the tools to make them easier to use"). Measured over every transcript,
  2026-11-22..29:
  - **Tool names.** Each brief and each automatic compaction's focus now says a tool is called by its full name
    (`mcp__sandboxes__list_work`, `mcp__machine__read_work`) and a built-in never takes the prefix. That week, 53 of the
    orchestrators' failed calls were a portal tool called bare, and 16 were a built-in called as `mcp__sandboxes__Read`. A
    worker is also told that Monitor and TaskStop are deferred: 17 calls failed on them.
  - **Messages to a stopped worker on an offline computer.** Such a message is held and goes when the computer's daemon
    says hello again, or with the worker once AWAY_RULES moves it. Before, the send was refused, at least 16 times that
    week.
  - **agent_transcript** takes `session` for `session_id` and `limit` for `last`, for workers and orchestrators. 27 calls
    failed on them that week.
  - **request_work** cuts a title over 120 characters at a word and says so in its reply. It used to refuse it: 23 times
    that week.
  - **Clearer refusals and limits.**
    - A new request whose strong overlap is in flight says, in its notice, that start_agent needs override_duplicate, a
      merge or a link. That week 269 starts were refused so.
    - A job title over 80 characters is refused with how much to cut and a cut to start from.
    - message_agent's title is marked required for a worker not on the request yet.
    - stop_agent move_to mid-turn says it is by design and what to do.
    - start_agent with machine alone, on a computer whose daemon makes no light agent folders, says so and names a free
      sandbox there and the computers whose daemons do. It used to say "runs workers in sandboxes only".
    - The schemas give their length limits: a waiting_on_person question (300 characters), blocked_on `what` (200) and
      a portal_logs regex (100).
