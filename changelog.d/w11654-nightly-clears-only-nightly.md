- **A nightly report releases only the requests that wait on the nightly** (w11654, lothsahn). It cleared every `lock`
  blocker, so on 2026-12-27 holds such as "lothsahn-ffu-steam-setup-go" were released and work a person had stopped was
  started. A named hold with no holder and no time now stays until the orchestrator, the dispatcher or a person clears it: it
  is no longer stalled after a day, and list_work says who must clear it. A hold with an `until` ahead is not stalled before
  it, and a time blocker whose time cannot be read no longer clears at once. Blocks already set need no edit.
