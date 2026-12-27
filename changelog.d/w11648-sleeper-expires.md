- **A sleeping worker no longer holds a small computer's only build slot for hours** (w11648): on a computer with `steady_ffu`, a released
  FFU slot waits 10 minutes for the workers asleep in line, then goes to whoever asks; the sleepers keep their places. The daemon's log now
  also says why a take was refused.
