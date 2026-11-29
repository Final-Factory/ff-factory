- **A worker shows "starting" while its machine's daemon fetches its message's attachments** (w61): the session's status reads
  `starting`, "fetching 2 attachments (359 MB) before its first turn", and the ledger says "<id> starting (fetching …)",
  instead of the Stopped, 0 turns it kept from its creation until the first turn. On 2026-11-28 the 377 MB Lens Scout demo
  took about 5 minutes to reach cassidy-pc; worker edec9db8 showed Stopped and its request Stalled all that while, and a
  request (w60) was filed to debug a fault that was not there. A session already mid-turn keeps its own status; the portal
  still counts the sent turn as starting (w3597), so a refusal at the agent cap after the fetch still goes back in the
  queue; and a fetch that throws now reports the start failed instead of leaving it silent. Needs the machine's daemon updated.
