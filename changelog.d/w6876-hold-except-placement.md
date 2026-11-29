- **A held or drained computer's except list now lets its requests start by themselves** (w6876, lothsahn: "Let w6342 go
  through as an exclusion though"). Before, only `start_agent`'s check and list_machines read the list: the queue, the
  capacity ping, the live state (the WRONG flag) and room shares saw the computer as held for everyone, so the excepted
  requests sat Queued beside an idle machine. One helper, `holdLetsThrough` (shared/capacity.ts), now answers it for
  `roomNow`/`roomForWork`/`roomIds`/`heldText`, `pickComputer` (through `forWork`), resume moves and `workLive`; requests
  outside the list still stay queued, and the hold itself is unchanged.
