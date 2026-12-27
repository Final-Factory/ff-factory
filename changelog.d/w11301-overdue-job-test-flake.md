- Tests: the check that an update sent while an overdue job holds the lock is taken no longer fails now and then. The
  daemon's own tick at connect could still be looking (and have found no job) when the test wrote its stale job; the test's
  first look joined that one, so the 5 min watch came out 10 s short. The test now waits for that tick first (w11301).
