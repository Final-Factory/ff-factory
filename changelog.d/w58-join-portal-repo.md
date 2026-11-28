- **A PC joining a portal clones that portal's repo, and a project with no Unity hears nothing of Unity** (w58, w57). The
  join scripts the portal serves (`/join/windows.ps1`, `/join/unix.sh`) now carry its `repo.url`, project name and
  `project.unity`. Before, every join cloned Final Factory's repo (the installer's default), so Cassidy's PC joining Lens
  Scout's portal started cloning Final Factory. A portal with `project.unity: false` gets no Unity Hub hint, no "Unity
  editors at once" question (`install.ps1 -NoUnity`, `install.sh --no-unity`, and `worker.ts install --no-unity`, which
  accepts `--max-unity 0`), and its GitHub token line names its own repo. Final Factory's joins are unchanged.
