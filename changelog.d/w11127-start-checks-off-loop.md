- Daemon start (w11127): the file checks of the first minutes after a restart (slot homes, player leases, what deleted light
  folders left, the hello's tool versions) run on threads of their own. On BEAST a few of them took 43 to 109 s each and the
  daemon answered nothing meanwhile. The checks are the same. A check that takes 2 s or more is named in daemon.log with its
  slowest file call, and the hello no longer waits more than 25 s for the tool versions. The clean-up of
  stopped and closed workers' clones, and the start and end of the read-log helper, no longer hold the daemon either.
