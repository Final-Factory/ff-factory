- **A new worker started for a request a drain lets through gets its first prompt** (w6876). `start_agent` sends the brief
  before it links the worker to its request, so the drain's resume hold (w5937) saw a worker on no request and queued the
  brief of w6342's new worker on lothlaptop. `machineHold` now also reads the request the worker was started for
  (`startingFor`); a worker started for a request outside the list is still held, and the drain is unchanged.
