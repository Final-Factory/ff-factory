- **The data guard and the spend record's start-up jobs no longer hold whole transcripts in memory** (w11540). Compressing a
  300 MB transcript took 1,062 MB of memory and now takes 158 MB; the jobs that fill in and repair what requests cost keep
  only the numbers they need from each transcript. The files and the figures stay the same. Needs a portal deploy.
