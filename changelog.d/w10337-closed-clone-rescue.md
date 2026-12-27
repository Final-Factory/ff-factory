- Clean-up (w10337): a closed worker's git clone with unpushed work no longer stays for good. daemon.json `closedCloneRescueMode`
  `warn` (the default) logs it, `on` pushes the work to rescue branches on its private GitHub repository and then removes the
  clone, `off` does neither.
