- **Worker fence: each sandbox's fenced editor has its own home** (w5616, every OS). A fenced editor's HOME (Linux, macOS),
  APPDATA and LOCALAPPDATA (Windows) and `.unity-mcp` status folder were the one `<root>/home` all slots shared; each is now
  `<root>/home/editors/<sandbox>`, made with `ensureOwnDir`, and a sandbox with no valid id or a home that cannot be made keeps
  the shared one. The daemon reads every slot's status folder and the shared one, from its own start too, so an editor that ran through a
  daemon restart is found; a link planted at `home/editors` is replaced. docs/worker-fence.md, "Editor home".
- **A shell ignores a link planted at its sandbox's shell-groups folder** (w5616, review of #1815): the `.zshenv` takes
  `shell-groups/<sandbox>` only when it is a folder and not a link, so a link planted there sends that shell's lines to the
  top folder instead of through the link.
