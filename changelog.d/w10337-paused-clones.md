- Clean-up (w10337): a stopped worker's git clone that GitHub has whole is unused disk while its request waits. daemon.json
  `pausedClonesMode` `warn` (the default) logs what it would free, `on` removes the clone and leaves a script that fetches it
  back at the same branch and commit, `off` does neither. On m3 seven such FFU checkouts held about 6.7 GB.
