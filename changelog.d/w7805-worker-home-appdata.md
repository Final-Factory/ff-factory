- **Windows worker homes get AppData\Local, Roaming and LocalLow** (w7805, for lothsahn). With worker isolation's `home`,
  USERPROFILE is `<root>\home\workers\<sandbox>`; without `AppData\Local` there, .NET Framework's
  `GetFolderPath(LocalApplicationData)` answers "" and MSBuild 18 (Visual Studio 2026) fails a C++ build with MSB4018
  GetOutOfDateItems (w7597, w7697 on LothDesktop). Each launch makes the three folders with the home (link-safe, like the
  rest of it), and the daemon's start, so every update, heals the homes already there, slot and light agent folders alike,
  with a `worker home <name>: made ...` line in daemon.log. Docs: worker-fence.md ("Agent home"). Tests:
  `workerIsolation.test.ts`.
