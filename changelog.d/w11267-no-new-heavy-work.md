- **A computer can be set to take no new heavy work** (w11267): `machine_settings` `noNewHeavyWork`, off everywhere by default.
  While it is on, automatic placement and `start_agent` keep new FFU and Unity builds, editors, play and timed work off that
  computer and say why; work that needs only an agent slot still starts there, and running workers go on. An owner sets and
  lifts it. ([docs/machines.md](docs/machines.md), "A computer's work settings")
