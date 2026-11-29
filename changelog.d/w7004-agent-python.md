- **Agents run a pinned python of their own** (w7004 step 6, every OS): python 3.13.17, installed by the pinned uv (which
  checks the download's SHA-256) at `<root>\tools\python` on Windows and `<root>/daemon/agent-python-3.13.17` on Mac and
  Linux, by the installer and every update, warn-only. Its folder goes first on agents' PATH, so `python` in an agent's
  shell is the same on every machine instead of whatever the computer has (BEAST ran 3.10.11, LothDesktop 3.13.15). The
  drift check's new `agentPython` line names a machine off the pin. Emergency route: rename its stamp or folder
  (docs/worker-install.md). Tests: `agentPython.test.ts`.
