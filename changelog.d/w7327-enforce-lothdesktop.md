- **Baseline runner enforce is on at main for LothDesktop** (w7327). `deploy/baseline-runner.conf` gains `machine
  lothdesktop enforce`, so LothDesktop's runner enforces once its `runner.conf` also says `mode=enforce` (an administrator
  step). Every other machine stays warn. The way back with nobody at the machine is a commit appending `machine lothdesktop
  off` (or `all off`); the runner reads it within the hour, before it fetches any code.
