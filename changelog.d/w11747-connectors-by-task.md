- **The claude.ai connectors follow the task alone, and every worker and standing agent has the MCP allowlist** (w11747, lothsahn).
  Config `claudeAiConnectors` `true` no longer loads Gmail, Drive and the rest for work that does not name them, nor drops the list;
  `false` keeps them out of all work. Outreach work keeps them, now with a list that still leaves out the home's own servers, and a
  worker handed such work restarts to get them. Docs corrected: Claude Code never loads connectors on a vault (`claude setup-token`) token.
