- **A request whose resume is only late because its computer is updating no longer reads Stalled** (w11625). When a wait
  clears while the worker's computer updates or its link drops, the request shows Blocked on that computer and starts by
  itself, and the requests behind it get no "may wait forever" notice. After 25 minutes, or three lost tries, it is Stalled
  and the notices go as before. Tries lost during a computer's update no longer use up the three.
