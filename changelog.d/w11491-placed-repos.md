- **A light agent folder kept only for where its repositories are now says whether it could go** (w11491; warn-only, nothing
  more is deleted). A bare repository, a repository inside another, or a linked worktree kept a folder even with everything
  in it saved. When that is all that keeps it, the daemon now checks those repositories like any other clone, and that every
  worktree and the repository it belongs to are inside the folder. The journal's refusal then ends with "Warn-only (w11491): would delete
  it" and what was checked, or "it would stay" and the reason (for one, the path of a worktree outside the folder). Docs: machines.md.
