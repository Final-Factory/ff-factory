- **A portal on Windows can sign a Google account in to the Antigravity CLI from its vault page** (w8912; ben: "i want to use
  the antigravity cli, like we use claude code, not api"): the Wingman instance portal runs on BEAST (Windows), where the
  sign-in refused with "no pinned Antigravity CLI for win32". It now downloads the pinned Windows agy (`agy_cli_windows_x64.zip`,
  opened with Windows' own tar), runs it with a Windows environment kept inside its private home (USERPROFILE, APPDATA, TEMP),
  and signs in with `agy acp --login` on plain pipes: no pty on Windows, and unlike `agy -p` (which gives up after 60 s) it
  waits for the code as long as the person needs. A cancelled sign-in's home is removed once agy.exe has exited (Windows keeps
  its files busy until then). Linux and macOS portals sign in as before.
