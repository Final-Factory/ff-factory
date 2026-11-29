- **A worker's [needs you] card no longer leaves the Waiting tab when more than 100 other requests change** (w6872, lothsahn:
  "You said there are cards waiting on me but none appear in the waiting for input tab"). The page got only the 100 requests
  changed last, open and closed ranked together, so a request that only waited (w6706's and w6708's [needs you], raised 06:13
  and 07:00 UTC) left the page, and with it its card, while list_work and the w6813 duplicate guard read the whole ledger. The
  page now gets every open and stalled request, and the newest 100 closed in the last 3 days. The w6813 guard refuses an
  ask_person copy only when the card is on the person's tab by the tab's own steps (the page's list, then waitingItems over
  its live state): `Orchestrators.onWaitingTab`. Tests: `orchestratorsWaits.test.ts` (w6872).
