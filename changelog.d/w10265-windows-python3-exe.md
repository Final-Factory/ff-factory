- **`python3` in a Windows agent's shell is the agents' pinned python** (w10265, lothsahn). `<root>\tools\python` had only
  `python.exe`, so `python3` ran the Microsoft Store's, whose `sys.executable` is a path under the agent's own home folder
  that does not exist, and a script that started `sys.executable` failed with FileNotFoundError (ffu's
  `tools/test_postmerge_culprit.py` on lothlaptop). The folder now has `python3.exe`, a copy of `python.exe`; the next
  update adds it to a copy already placed, without replacing it. Code: `server/agentPython.ts`. Docs:
  docs/worker-install.md step 8b. Tests: `agentPython.test.ts`.
