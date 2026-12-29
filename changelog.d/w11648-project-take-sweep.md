- **A project's worker also sweeps the FFU slot it takes (w11648).** `ffu-slot take` removes the last holder's old build output when a slot
  changes hands, but the main daemon wrote that switch (`ffuTakeSweepMode`) as `off` into every project daemon's settings, so a slot taken by a
  project's worker was never swept. The project's daemon now takes the computer's own setting.
