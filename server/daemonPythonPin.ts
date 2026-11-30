/**
 * The daemon's own pinned Python on Windows (w6899) and its folder's name in the daemon's folder, with no imports (Mac and
 * Linux place python-build-standalone's build of the same version in the same folder, scripts/worker/tools.sh, w6923): the
 * command guard reads DAEMON_PYTHON_FOLDER through daemonReads.ts and evidenceGate.ts on every call (agentNodePin.ts says
 * why a pin file stays import-free).
 *
 * The build: python.org's own NuGet package `python` 3.13.17 (the full CPython layout of the installer, as a zip: stdlib,
 * ssl, sqlite, no `._pth`), from https://api.nuget.org/v3-flatcontainer/python/3.13.17/python.3.13.17.nupkg. Fetched and
 * checked on BEAST 2026-11-29 (w6899): its SHA-512 is NuGet's catalog packageHash
 * (DmZ5KLtPGVc8bNiPZRM7LgeyQ6XHFvM1tWqma7nsb4IyglbSLDop4joCdqxcam14YhH+q1JIkK0eVmKRlsaynA==), `sha256` is the same
 * bytes'. `exeSha256` is tools\python.exe and `treeSha256` the digest (agentNode.ts treeDigest) of the 1333 files under
 * tools\, unpacked with Windows' tar.exe, leaving out every `__pycache__` folder (Python writes them on its first run).
 */
export const DAEMON_PYTHON = {
  version: '3.13.17',
  package: 'python.3.13.17.nupkg',
  url: 'https://api.nuget.org/v3-flatcontainer/python/3.13.17/python.3.13.17.nupkg',
  sha256: 'dce409744b088f94c6e37ba41f8100c384c27e029e843237364c602d30d475e5',
  exeSha256: '7c2fc2b303a4ee3cc14cc17b47bc6e8bca98c78792edd123b846a560da44b203',
  treeSha256: '27cf7018af46711bfb8d8b39e0ee6e30ef2efbb44f5c7ee8f1f0b73cc9f14807',
} as const;

/** The copy's folder in the daemon's folder; the read fence gives it back to reads (daemonReads.ts FENCE_READ_ALLOW). */
export const DAEMON_PYTHON_FOLDER = `python-${DAEMON_PYTHON.version}`;

/**
 * The daemon's own python in `appDir`: python.exe on Windows, bin/python3 on Mac and Linux (w6923). `join` is the
 * platform's path join (path.win32.join for a Windows path on any host), so this file stays import-free.
 */
export const daemonOwnPythonPath = (appDir: string, platform: NodeJS.Platform, join: (...p: string[]) => string): string =>
  platform === 'win32' ? join(appDir, DAEMON_PYTHON_FOLDER, 'python.exe') : join(appDir, DAEMON_PYTHON_FOLDER, 'bin', 'python3');

/**
 * w7004 step 6: the agents' python of a Mac or Linux install, beside the daemon's (server/agentPython.ts; tools.sh
 * ff_place_agent_python places it through the pinned uv): the same version, a copy of its own. The read fence gives it back.
 */
export const AGENT_PYTHON_FOLDER = `agent-python-${DAEMON_PYTHON.version}`;
