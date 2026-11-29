- **The read log runs elevated, as its own task (w6599).** Windows lets only an elevated token enable the kernel providers
  the warn-only read log follows, so it never ran under the daemon's unelevated logon task (LothDesktop and BEAST: every
  try "access denied (5)"). The installer's one administrator prompt now registers the SYSTEM task `FFFactoryReadLog`, the
  same on every Windows PC, running the helper from `%ProgramData%\FFFactoryReadLog` (only administrators can write it);
  it serves the daemon's account alone over a local pipe, and the daemon falls back to its own child where the task is
  missing. An `install_helpers` update adds it to an install that lacks it; `read_log off` still turns it off with nobody
  there, and an uninstall removes it. Still warn only: nothing is refused.
