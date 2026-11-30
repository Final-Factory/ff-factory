- **The installer's administrator step runs only code the account cannot change** (w7036). On Windows the elevated
  half is now System32's PowerShell, with its program compressed on its own command line. It copies node.exe and the
  code into an Administrators-only folder under `<Program Files>\ffw-elevated` and checks each copy's SHA-256 against
  what the installer read. It runs the copies there with an allowlisted environment (machine variables, folders from
  Windows APIs, TEMP in that folder) and logs there instead of in `%TEMP%`. Warn only for now: when that cannot be done,
  it runs as before and says so. `FFW_ELEVATED_ROUTE=enforce` refuses instead. The recovery is
  `FFW_ELEVATED_ROUTE=old`. macOS and Linux never elevate.
