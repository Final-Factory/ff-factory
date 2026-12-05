- Windows-prompt firewall rules are listed, warn only (w8275): every inbound Allow rule outside the installer's groups on
  a finalfactory.exe or Unity.exe at any path, with its profile, remote addresses, whether it is open on Public or to any
  address and whether its program is still there. Said by `install`/`update`, by `worker.ts prompt-rules`, and on
  `list_machines` as `install.promptRules`; never drift, and nothing is removed until lothsahn's go.
