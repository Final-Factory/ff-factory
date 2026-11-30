- **The portal stops stalling on the overview's agents at work** (w7234): since w6993 every session event and every machine
  broadcast asked, for each agent a light agent folder ever had, whether its work was over, and each answer walked the
  whole ledger. On 2026-11-30 that blocked the event loop 3-6 s at a time: /api/health went unanswered (8cf5e26e3 was
  rolled back, then 545ca99ce itself was restarted twice), pages and daemons dropped. A folder's agents at work now read
  the requests by worker, built once per ledger change.
