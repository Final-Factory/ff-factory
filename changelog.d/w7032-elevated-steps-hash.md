- **The installer's administrator step refuses a swapped steps file** (w7032; lothsahn: "File the installer steps-file
  fix for all three OSes"). On Windows the elevated half now runs its `%TEMP%` steps file only if the SHA-256 on its
  own command line matches. It reads the file once and parses those same bytes, so a file swapped or edited after the
  installer wrote it runs nothing. Every step's fields are checked too: its own firewall.ps1 or devdrive.ps1, their
  parameters only, paths under the root, the shared admin key file, a SID that is one. That check only warns for now
  (`--check enforce` refuses). Recovery: `FFW_ELEVATED_HASH=warn`. macOS and Linux never elevate: their installers
  refuse root, and `elevatedSteps` refuses there.
