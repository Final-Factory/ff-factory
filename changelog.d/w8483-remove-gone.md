- Windows-prompt firewall rules on programs that are gone can be deleted (w8483, lothsahn's go in w8482):
  `worker.ts prompt-rules --root <root> --remove-gone` runs `firewall.ps1 -RemoveGone` through the installer's
  administrator step (one UAC prompt) and lists the rules before and after. It deletes only the rules the list says
  `program gone` (a path with `%`, a network or UNC path, or a drive that is missing is never judged gone), never one
  naming port 22 or sshd, and leaves the install's own groups and every other rule as they are. Run by hand per
  machine; no install or update runs it.
