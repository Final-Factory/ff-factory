- **A project's reply reaches the All projects chat once** (w11599, lothsahn). When a project's orchestrator answered several
  routed messages in one turn, the main portal handed the same text back for every one still open, each waking the chat. It
  now sends one line under the newest id that names the others, skips a copy (also after a restart), and never sends an
  empty or "-" follow-up. A different answer always arrives. Needs a deploy of the main portal only. Docs: master-view.md.
