- **The memory marks for builds beside a CI job are a live setting** (w10898, lothsahn). `machine_settings` takes setting
  `ciMemoryGB` on any computer: `8/12` pauses workers' builds below 8 GB available and lets them go on one by one from
  12 GB, `off` never holds them, `default` is 8/12 on biscuit and off elsewhere, as before. It holds at once and survives
  restarts; the read-back and `list_machines` show the marks set and the marks in use. Docs: machines.md.
