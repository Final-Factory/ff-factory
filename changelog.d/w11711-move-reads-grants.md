- **A held worker moves to a provider with room instead of being blocked and resumed about every minute** (w11711). A Claude
  account that does not open with this vault's key counted as room for a worker, so it was never moved. A new worker that
  started on another provider because Claude was full could be put back on Claude while its first message waited, with the
  same loop. The start line now also names the model a worker was moved to. Needs a portal deploy.
