- **An orchestrator's chat stays one conversation when it moves between Claude Code and Gemini** (w11755, lothsahn: "Can we
  make it so the chat conversation is shared between Gemini and Claude so there's not context lost?"). Each side used to
  resume its own last conversation and know nothing of what the other had said. Now the new side starts from a hand-off that
  FF Factory writes from the chat itself: the last compaction summary whole, every message since with who sent it, the
  replies, the tool calls and their results, and the person's last pictures. The side it leaves is asked for nothing, so a
  full account loses nothing. `orchestrator.moveContext: "resume"` brings back the earlier way.
