- **Reconnecting pages no longer stall the portal and drop the machines** (w7668, lothsahn). On 2026-12-02 the portal's event
  loop blocked for 2-66 s, three pages reconnected 343 times in 35 minutes, and the daemons' 8 s handshakes timed out, so
  beast, biscuit, lothdesktop and lothlaptop kept dropping. The stall profiles put most of the loop's time in rebuilding the
  requests-by-worker index once for each sandbox each time a machine was viewed (every session event and broadcast): it is
  now built once per ledger change (`Agents.byWorkerNow`), and a machine's view and the 5 s machine pass are one placement
  pass. A page's first state is built one page per turn of the event loop, so machine-link handshakes are served between
  two builds, and never for a socket the page already gave up on (`server/pageOpenQueue.ts`; `page socket open` lines gain
  `queued <ms>`). Pages whose attempts keep timing out wait longer for each and back off with a jitter (up to 60 s to
  open, 30 s between attempts), while a refused attempt still retries within about 2 s. Docs: portal-logs.md. Tests:
  `w7668AgentsAtWork.test.ts`, `pageOpenQueue.test.ts`, `socketPolicy.test.ts`. Local replay: `scripts/pageStormReplay.ts`.
