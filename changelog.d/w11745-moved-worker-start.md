- **A request that moves between computers has exactly one worker** (w11745, asked by lothsahn): a worker taken off a request
  while its start was still on its way to its computer started anyway and did the whole job, while the worker the ledger named
  never began. A request no longer moves off a worker whose start is on its way, and stopping one now stops that start too, its
  message going with the move. One that begins all the same keeps the request if the new worker has not begun; otherwise it is
  stopped and its work saved to a side branch. A worker whose request moved off it can set its CI wait and hand up follow-ups
  if the new worker has not begun, or is told who has the request and to push its work. An urgent request now stays at least 5
  minutes where a room move put it: it had no limit, and moved three times in two minutes.
  [docs/machines.md](docs/machines.md).
