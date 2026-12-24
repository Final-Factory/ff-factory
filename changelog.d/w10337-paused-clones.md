- Clean-up (w10337): the checked-out files of a stopped worker's git clone are unused disk while its request waits. daemon.json
  `pausedClonesMode` `warn` (the default) logs what they hold, `on` has git take out the unchanged ones and keeps the git folder
  whole (`git sparse-checkout disable` brings them back), `off` does neither. On m3 seven such FFU checkouts held about 6.7 GB. The worker's next start puts the files back.
