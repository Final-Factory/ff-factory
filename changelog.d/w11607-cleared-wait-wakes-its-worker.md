- **A cleared wait wakes the worker that registered it, not an older one of the same request** (w11607, lothsahn). In w10955 a
  worker waited on three pull requests' CI; one failed, one passed, and the third was another request's, so FF Factory turned
  it into a wait for that merge which no longer named the worker. The request was unblocked by handing an older worker, stopped
  on an offline computer, its kept check-in, and the waiting worker was never woken. The merge wait now keeps its worker, and
  never holds back that worker's other results: once the rest have cleared it is woken with all of them, a failure included. A
  check-in whose worker's computer is offline, paused or on hold is kept until it can be delivered (or dropped, logged, once
  outdated) and never marks a request unblocked by itself. Docs: orchestrators.md, machines.md.
