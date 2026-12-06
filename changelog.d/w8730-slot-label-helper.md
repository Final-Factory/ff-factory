- **A tools update re-seeds slot plugins in minutes, not most of an hour, on Windows** (w8730): each slot's plugin labels
  are set by a small label helper (`machine/winLabel.cs`, `SetSecurityInfo`) in about 15 processes instead of about 390
  icacls runs. On LothDesktop under full CPU load a tools job of 54 slots took 48 minutes and refused every machine
  update meanwhile; a slot now takes 3-4 s (was 17-86 s, measured on a copy). The labels are the same as icacls's,
  entry by entry, and the helper never labels through a junction; anything it cannot set falls back to icacls.
