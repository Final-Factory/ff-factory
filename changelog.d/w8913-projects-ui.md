- The admin adds a project from a `+` at the end of the tab bar, or from Settings, Projects & People, where projects
  can also be archived and brought back (w8913). The hub gives each new project a cell port and folder and asks root
  for its cell through `<dataDir>/cell-requests/<id>.json`; root's `fffctl cell apply` answers in `cell-results/`, and
  the projects list shows whether the cell started. Off the VM the request waits and the tab says the project is not
  running. Only the admin sees the `+`: `/api/projects` now says `admin`.
