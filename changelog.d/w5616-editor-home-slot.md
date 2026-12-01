- **Worker fence: each sandbox's fenced editor has its own home** (w5616, every OS). A fenced editor's HOME (Linux, macOS),
  APPDATA and LOCALAPPDATA (Windows) and `.unity-mcp` status folder were the one `<root>/home` all slots shared; each is now
  `<root>/home/editors/<sandbox>`, made with `ensureOwnDir`, and a sandbox with no valid id or a home that cannot be made keeps
  the shared one. The daemon reads every slot's status folder and the shared one. docs/worker-fence.md, "Editor home".
