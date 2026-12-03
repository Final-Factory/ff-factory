- **Baseline runner: the way back is tested live on LothDesktop** (w7327). With `machine lothdesktop off` appended at
  main, LothDesktop's enforce runner read it at its next hourly run and stopped with "nothing fetched". The line is removed
  again, so LothDesktop is back on enforce at main.
