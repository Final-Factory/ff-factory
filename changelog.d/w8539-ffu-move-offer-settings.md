- **The ffu move offer skips computers whose work settings bar the worker** (w8539, after w8509). The w7581 offer to move a
  long ffu slot waiter named any computer with a free slot, so it offered LothLaptop (noGpuWork) for w8527, a Dyson Bot
  frame-time A/B. It now leaves out a computer whose noBuildWork, noGpuWork or noLoadTests bars the waiter's open work, as
  moves and lost-worker restarts do. `gpuWorkOf` also counts FFU work (an ffu-repo request, or agent work naming ffu, as w8527
  was filed) that times or captures the renderer as GPU work: a frame-time, frame-rate or fps A/B, GPU time, a timed run,
  or stills. Plain cargo builds and tests, a build A/B, a perf fix or a CPU benchmark stay off noGpuWork.
