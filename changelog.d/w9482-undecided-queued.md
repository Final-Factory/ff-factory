- **A request the dispatcher has not decided yet shows Queued, not Working** (w9482, lothsahn: "If they're queued why are
  they working in the dispatchers view?"). On 2026-12-16 about 150 FFU fix requests sat in the dispatcher's pile as
  "Working (the dispatcher has it to decide)" while about 19 workers ran. A `new` request has no worker, no sandbox and no
  agent slot, so its live state is now Queued: "waiting for the dispatcher to decide it, since N min ago", then the room a
  computer it could take has ("lothdesktop has an agent slot for it", or "no computer that could take it has an agent slot
  now" with each computer that has room but cannot take it, such as all its FFU build slots held). It carries no WRONG flag
  (one left undecided still turns Stalled, w2217); a queued request beside room keeps its flag. While the dispatcher is held
  by its usage limit an undecided request is Blocked on that limit, not Working (w5921). Working now means a worker is
  mid-turn or its own job runs. Docs: orchestrators.md (the live-state table). Tests: `workState.test.ts` (w9482),
  `orchestratorsLegs.test.ts`, `orchestratorsPeople.test.ts`, e2e `orchestrators.spec.ts`.
