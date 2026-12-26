- **A project's own daemon on a shared computer gives its workers the main install's pinned tools** (w11595): on biscuit,
  Final Factory's daemon found no Rust, no pinned node (it fell back to the computer's v24.21.0) and no pinned Python (3.14.4
  instead of 3.13.17), because it looked only in its own folder, which the installer places nothing in. Rust, node, the agents'
  Python, git-lfs and the daemon's own Python now come from the main install when a project's daemon has none, as uv, gh, agy,
  ShellCheck and gitleaks already did. On Linux and macOS the workers' read fence gives back exactly those tool folders of the
  main install, read only (it refused gh there); its settings, secrets, tokens and logs stay closed. On Windows a light
  project also finds the main root's Rust, node and Python. No tool is copied, and a main daemon's workers keep what they have.
- **A project's daemon says when a tool its workers need is missing** (w11595): one log line, `project tools (w11595): ready: ...`
  or `NOT READY: ...` with each reason, looked at again every 5 minutes while one is missing, and list_machines shows
  `NOT READY for this project's work: ...` without asking for detail. Needs a portal deploy and a machine update.
