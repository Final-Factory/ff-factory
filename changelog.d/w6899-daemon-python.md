- **The Windows daemon gets its own pinned Python, and a Microsoft Store alias never counts as one** (w6899, lothsahn:
  "Python and every worker tool get installed into ffw by the installer or updater, and machines are identical per OS").
  LothLaptop's daemon had only the Store alias on its PATH, so every `unity-slot run` there was refused ("bench queue
  (w5572): no python on a trusted PATH"). No machine had a python from the installer: BEAST's daemon ran Ben's profile
  Python 3.10 and LothDesktop's a 3.12. The installer and every machine update now put python.org's 3.13.17 package at
  `<root>\daemon\python-3.13.17` (hash-pinned, labelled Medium, given back by the read fence), and the daemon runs
  bench_queue.py and pr_evidence.py with it. A machine where it cannot be placed warns and keeps the python it had.
  `resolveTrusted` skips `Microsoft\WindowsApps` folders and the refusal names the alias it skipped. list_machines' baseline
  probes the python the daemon trusts and shows `missing (only the Microsoft Store alias)` for that case. Takes effect at
  each machine's next update. Docs: machines.md ("The daemon's python"). Tests: `daemonPython.test.ts`,
  `trustedEvidence.test.ts`, `baseline.test.ts`.
