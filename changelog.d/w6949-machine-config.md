- **Every worker reports where it is off its machine config** (w6949, warn only; lothsahn: "All differences between
  machines should be recorded in the config files"). One `machine.json` per machine, at the OS's config place outside
  the ffw root (`%ProgramData%\FinalFactory`, `~/Library/Application Support/FinalFactory`,
  `$XDG_CONFIG_HOME/finalfactory`), is to hold daemon.json's chosen keys, the portal's values for the machine (its record,
  NO_TIMED_RUNS/NO_PLAYERS, config.json's machines section) and its holds. Secrets are refused. The daemon reads it and
  sends the report in its hello. list_machines shows `machine config (w6949, warn only): ...`, and every update, tools run
  and fresh install prints a WARNING line. Nothing writes the file or acts on it yet: the converging stage needs
  lothsahn's go. BEAST's system-settings hold moved to `SYSTEM_SETTINGS_HOLDS` (shared/machineConfig.ts), with the same
  refusal. Docs: docs/machine-config.md. Tests: `machine/machineConfig.test.ts`.
