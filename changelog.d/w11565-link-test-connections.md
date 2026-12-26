- The worker update test over the daemon's link no longer fails with "read ECONNRESET": its driver closes each connection
  after one answer, so no request reuses one that is being closed (w11565).
