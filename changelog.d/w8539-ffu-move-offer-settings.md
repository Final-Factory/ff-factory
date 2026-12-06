- **The ffu move offer skips computers whose work settings bar the worker** (w8539, after w8509). The w7581 offer to move a
  long ffu slot waiter named any computer with a free slot, so it offered LothLaptop (noGpuWork) for w8527, a Dyson Bot
  frame-time A/B. It now leaves out a computer whose noBuildWork, noGpuWork or noLoadTests bars the waiter's open work, as
  moves and lost-worker restarts do. `gpuWorkOf` also counts FFU work that renders as GPU work: a frame-time or frame-rate
  A/B, a benchmark or profile, an offscreen still, capture or clip, or a window. Plain cargo builds and tests stay CPU work.
