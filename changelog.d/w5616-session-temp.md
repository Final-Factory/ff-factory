- **Each agent's zsh here-documents and Claude Code temp go in its own temp folder, on every OS** (w5616): an agent now
  gets `TMPPREFIX=<root>/tmp/ffa-<id>/zsh` and `CLAUDE_CODE_TMPDIR=<root>/tmp/ffa-<id>` with its TMP, TEMP and TMPDIR.
  Before, only the macOS fence set them, to `<root>/tmp/zsh` and `<root>/tmp/claude-code`, folders every slot wrote:
  278 of m5's 640 per-slot fence warn lines on 2026-11-29. The fence's shared values stay as the fallback of a launch
  with no temp folder of its own. Needs a daemon update; running agents keep theirs.
