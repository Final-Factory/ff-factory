- **A pull request held back in the CI queue keeps its place however long it waits** (w10890): the 6-hour limit on a CI run now
  counts from the queue's admission, so time held back no longer clears the wait. A merge-on-green wait whose worker's computer
  is on hold, paused or offline is still admitted, tested and merged; a red run or a conflict still goes to the worker.
- **`ci_hold` can put a lost CI wait back** (w10890): `requeue: ["w123"]` sets a request's last merge-on-green wait again at its
  old place in the queue, with `blocked_on`'s checks and without resuming the worker.
