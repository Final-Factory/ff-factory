- **"No new heavy work" on a computer lifts itself and holds back build slots too** (w11267): `machine_settings` `noNewHeavyWork`
  now takes an end, a time (`until`) or a request (`until_request`), and queued work starts again when it comes. While it is on,
  no worker there gets a new FFU or Unity build slot: it is told why and how to carry on. An owner can let one request
  through in their own words (`heavy_work_yes`), and the computer's row on the dashboard shows the reason, who set it and the end.
  ([docs/machines.md](docs/machines.md), "A computer's work settings")
