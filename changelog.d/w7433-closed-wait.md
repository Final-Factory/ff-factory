- **A worker that waits on a request already closed is resumed at once with its outcome** (w7433). w5616's worker ended its
  turn "blocked on the follow-up I handed up" four minutes after that follow-up (w7406) closed as done, and sat stopped 2 h:
  the ledger matched only a follow-up still open and never gates on a closed request. Such a report now resumes its worker
  within a minute with the request's outcome (once per worker and request). `blocked_on` and `decide_work` block on a closed
  request are refused with its outcome, and a wait on a report that is already in is refused with that report. `read_work`
  lists the follow-ups a request handed up with their ids and states, and lets its worker read them. Needs a portal deploy.
