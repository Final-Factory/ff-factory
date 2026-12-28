- **Workers and standing agents load only the plugins and MCP servers their work needs** (w11747, lothsahn). ff-discord, ff-speckit and
  the claude.ai connectors load when the request (or a standing agent's charter) names that work, as ff-marketing did; an MCP server that
  neither FF Factory nor the repository named is left out, with one log line; a worker in a game sandbox whose requests are all on other
  repositories gets no Unity bridge. The same rule holds on Claude Code and on agy (`server/sessionTools.ts`). ff-agents and the guards
  always load. A worker handed work that needs a missing plugin restarts before that turn. Config `sessionTools` "all" is the way back.
