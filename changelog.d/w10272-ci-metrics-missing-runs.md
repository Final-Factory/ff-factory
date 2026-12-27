- **The CI metrics collector no longer loses runs** (w10272). It looked only at the newest 100 completed runs, so a run that
  finished, or was run again, after 100 newer ones was never recorded: 8 runs and 14 attempts of ffu's 1,034 runs in the 24 h
  from 2026-12-23 03:00Z. Each look now also reads a few six-hour slices of the past and records whatever is missing, earlier
  attempts included. The backfill saves its place only after a day's runs are written; a portal restart in between had lost
  6 runs of 2026-11-28.
