- **An agent's host process no longer holds the computer's own call token** (w11567): a new host was started with the daemon's
  `FF_DAEMON_TOKEN` in its environment. Each agent's commands already used the agent's own, but where a worker can read its host's
  environment it could have called the daemon as the computer itself. The token now stays in the daemon.
