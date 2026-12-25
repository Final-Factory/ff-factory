- **A cleared CI hold gives every held request its CI wait back at once** (w11474, lothsahn). After a mass merge's or a
  broken trunk's hold cleared, each held worker was woken one a look of the blocker watch (about 3 minutes) to merge and push,
  its merge on green and its place in the CI queue thrown away, and none at all while any other hold held: 13 ffu requests
  still waited 95 minutes after theirs had cleared. The waits now go straight back into the CI queue, with their merge on
  green, at the time they were first set, through a second hold and a portal restart; the queue merges the trunk in, starts a
  fresh run and wakes a worker only on a conflict. `ci_hold requeue` also takes a request whose only wait is a cleared hold.
