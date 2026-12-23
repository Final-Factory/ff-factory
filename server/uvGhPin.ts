/**
 * The uv (with uvx) and gh the installer places beside the worker's node, git and git-lfs (w7004; docs/worker-install.md
 * "Mac and Linux" and "The agent tools"), with no imports (gitLfsPin.ts says why a pin file stays import-free).
 *
 * Step 2 of w7004: placed on every install and update, hash-checked. Step 3b: the daemon runs the uv, for the Unity MCP's
 * uvx, the cache warm-up and the prune (machine/sharedCaches.ts pinnedUv), and the computer's until it is placed; step 4: the
 * daemon and agents run the gh the same way (pinnedGh). Mac and Linux: scripts/worker/tools.sh places them at <root>/daemon/uv-<v>
 * and <root>/daemon/gh-<v> (its pins are tied to these by scripts/worker/tools.test.ts); Windows: server/agentUvGh.ts, at
 * <root>\tools\uv and <root>\tools\gh.
 *
 * Each digest was checked against the publisher's own checksum file for the release on 2026-11-29 (w7004), and every
 * archive was downloaded and hashed then, and its layout read (the `inner` fields below).
 */
export interface PinnedAsset {
  /** The release asset's file name. */
  file: string;
  sha256: string;
  /** Where the tool's folder starts in the archive: a folder to unpack from, or '' for files at its top. */
  inner: string;
}

/** `<process.platform>-<process.arch>`, for the builds Final Factory runs on. */
export type PinnedTarget = 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'linux-arm64' | 'win32-x64';

export interface PinnedTool {
  version: string;
  /** The release's download folder; each asset's file name follows. */
  base: string;
  assets: Record<PinnedTarget, PinnedAsset>;
}

/**
 * uv 0.13.10. The Mac and Linux tarballs hold uv-<target>/uv and uvx; the Windows zip holds uv.exe, uvx.exe and uvw.exe at
 * its top.
 */
export const PINNED_UV: PinnedTool = {
  version: '0.13.10',
  base: 'https://github.com/astral-sh/uv/releases/download/0.13.10',
  assets: {
    'darwin-arm64': { file: 'uv-aarch64-apple-darwin.tar.gz', sha256: 'e419bf07533bdbf48795fc793601c834dd79db57a8c49ce8e25cfe3a8639958d', inner: 'uv-aarch64-apple-darwin' },
    'darwin-x64': { file: 'uv-x86_64-apple-darwin.tar.gz', sha256: '153e03197588204c04fc4c81cc4bafbfa4280222a385e4ee36a87aeec0ae63b4', inner: 'uv-x86_64-apple-darwin' },
    'linux-x64': { file: 'uv-x86_64-unknown-linux-gnu.tar.gz', sha256: 'bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c', inner: 'uv-x86_64-unknown-linux-gnu' },
    'linux-arm64': { file: 'uv-aarch64-unknown-linux-gnu.tar.gz', sha256: '14590f644805a6234ffe071154340669e38137f38e60aa9629690119704107d2', inner: 'uv-aarch64-unknown-linux-gnu' },
    'win32-x64': { file: 'uv-x86_64-pc-windows-msvc.zip', sha256: '297b3881fe1adfb922becc2c1613202abb41dc83ea5ff43d472aa087ca1f8683', inner: '' },
  },
};

/**
 * gh 2.106.0. Each archive holds gh_<v>_<os>_<arch>/bin/gh, but the Windows zip: bin/gh.exe at its top. (The Mac zips and
 * the Linux tarballs also hold the man pages and the licence.)
 */
export const PINNED_GH: PinnedTool = {
  version: '2.106.0',
  base: 'https://github.com/cli/cli/releases/download/v2.106.0',
  assets: {
    'darwin-arm64': { file: 'gh_2.106.0_macOS_arm64.zip', sha256: '22b2b723dfbc69b6022b1b08604ff51c0db5aa8b6774b4ced1a47b8413a995d6', inner: 'gh_2.106.0_macOS_arm64' },
    'darwin-x64': { file: 'gh_2.106.0_macOS_amd64.zip', sha256: 'f43a04a5ffe0717e2e39d7591cbc50db24c6c38d09d0ea4998be27cd197758e3', inner: 'gh_2.106.0_macOS_amd64' },
    'linux-x64': { file: 'gh_2.106.0_linux_amd64.tar.gz', sha256: 'a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033', inner: 'gh_2.106.0_linux_amd64' },
    'linux-arm64': { file: 'gh_2.106.0_linux_arm64.tar.gz', sha256: '5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67', inner: 'gh_2.106.0_linux_arm64' },
    'win32-x64': { file: 'gh_2.106.0_windows_amd64.zip', sha256: 'd406f442ca0baa3d3e9c695e9cded1aa48e67dad3294b8947e5ab84f980b4844', inner: '' },
  },
};

/** Their folder names in a Mac or Linux root's daemon folder (tools.sh ff_uv_dir, ff_gh_dir). */
export const DAEMON_UV_FOLDER = `uv-${PINNED_UV.version}`;
export const DAEMON_GH_FOLDER = `gh-${PINNED_GH.version}`;

/**
 * Google's Antigravity CLI (`agy`) 1.5.30 (w8014, bumped from 1.5.23 in w9251): the release archives of
 * github.com/google-antigravity/antigravity-cli, each digest read from GitHub's own asset digest for the release on
 * 2026-12-15 (Mac arm64 and Windows x64 archives also downloaded, hashed and verified then). Bumped past 1.5.26 because
 * 1.5.23 loaded all ACP client-configured MCP servers eagerly into a ~60 KB schema budget and silently dropped the
 * largest machine tools (timed_place, blocked_on, waiting_on_person, read_work, etc.); 1.5.26+ switches ACP MCP servers
 * to lazy loading through call_mcp_tool by default so every tool stays available. Each archive holds one program at its
 * top, `antigravity` (`antigravity.exe` on Windows); Google's own installer (antigravity.google/cli/install.sh) copies
 * it to `agy`, and so do we, at `bin/agy` (`bin\agy.exe`). Mac and Linux: tools.sh at <root>/daemon/agy-<v>; Windows:
 * agentUvGh.ts at <root>\tools\agy. The CLI updates itself in the background where it can write its own file: the
 * installer puts the pinned one back at each update.
 */
export const PINNED_AGY: PinnedTool = {
  version: '1.5.30',
  base: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.30',
  assets: {
    'darwin-arm64': { file: 'agy_cli_mac_arm64.tar.gz', sha256: 'c211043dbfdc7883dd93be668cddb0677fb95ddfeaeb5a14a732016c8755bb5e', inner: '' },
    'darwin-x64': { file: 'agy_cli_mac_x64.tar.gz', sha256: '3551bf334a3f408a5bf1a208b63968e2fa5e61843d4e55d3e8180c19cc02dcb5', inner: '' },
    'linux-x64': { file: 'agy_cli_linux_x64.tar.gz', sha256: '716f4af3c71492cb6b42a71bce39cce7f861c301f6919ba5348c295adb036060', inner: '' },
    'linux-arm64': { file: 'agy_cli_linux_arm64.tar.gz', sha256: '7e03cd5ba796e4ee2c961e3085a1fe6561e7bb554e5f27f4c7535171c33ed192', inner: '' },
    'win32-x64': { file: 'agy_cli_windows_x64.zip', sha256: 'dfb2ba062dfe808a1ff698070e568a7cab2a999b1fc04afb5550d181aa7b37bf', inner: '' },
  },
};

/** Its folder in a Mac or Linux root's daemon folder (tools.sh ff_agy_dir). */
export const DAEMON_AGY_FOLDER = `agy-${PINNED_AGY.version}`;

/**
 * ShellCheck 0.11.0 (w8987), the version CI's vm-scripts lint job runs (the apt shellcheck of ubuntu-26.04, whose log prints
 * `version: 0.11.0` then `shellcheck: clean`, checked 2026-12-10): it matches CI so `npm run prepush` and CI agree, and it
 * moves with CI's. The release archives of github.com/koalaman/shellcheck, each digest read from GitHub's own asset
 * digest for the release on 2026-12-10 (the project publishes no checksum file), and every archive downloaded, hashed and listed
 * then. The Mac and Linux tarballs hold shellcheck-v0.11.0/shellcheck (beside LICENSE.txt and README.txt); the
 * Windows zip, which the project builds for x86_64 only, holds shellcheck.exe at its top. The tar.gz is pinned, not the
 * smaller tar.xz, so the unpack needs no xz. Placed with the program alone in `bin` (its own folder, so PATH gets that and
 * nothing else): Mac and Linux: tools.sh at <root>/daemon/shellcheck-<v>/bin/shellcheck; Windows: agentUvGh.ts at
 * <root>\tools\shellcheck\bin\shellcheck.exe. `npm run prepush` runs it (scripts/prepush.ts); the daemon never does.
 */
export const PINNED_SHELLCHECK: PinnedTool = {
  version: '0.11.0',
  base: 'https://github.com/koalaman/shellcheck/releases/download/v0.11.0',
  assets: {
    'darwin-arm64': { file: 'shellcheck-v0.11.0.darwin.aarch64.tar.gz', sha256: '339b930feb1ea764467013cc1f72d09cd6b869ebf1013296ba9055ab2ffbd26f', inner: 'shellcheck-v0.11.0' },
    'darwin-x64': { file: 'shellcheck-v0.11.0.darwin.x86_64.tar.gz', sha256: 'c2c15e08df0e8fbc374c335b230a7ee958c313fa5714817a59aa59f1aa594f51', inner: 'shellcheck-v0.11.0' },
    'linux-x64': { file: 'shellcheck-v0.11.0.linux.x86_64.tar.gz', sha256: 'b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6', inner: 'shellcheck-v0.11.0' },
    'linux-arm64': { file: 'shellcheck-v0.11.0.linux.aarch64.tar.gz', sha256: '68a8133197a50beb8803f8d42f9908d1af1c5540d4bb05fdfca8c1fa47decefc', inner: 'shellcheck-v0.11.0' },
    'win32-x64': { file: 'shellcheck-v0.11.0.zip', sha256: '8a4e35ab0b331c85d73567b12f2a444df187f483e5079ceffa6bda1faa2e740e', inner: '' },
  },
};

/**
 * gitleaks 8.30.1 (w8987): the release archives of github.com/gitleaks/gitleaks, each digest checked against the release's own
 * gitleaks_8.30.1_checksums.txt (and GitHub's asset digest) and every archive downloaded, hashed and listed on 2026-12-10. Each
 * holds `gitleaks` (`gitleaks.exe` on Windows) at its top, beside LICENSE and README.md. Placed with the program alone in `bin`:
 * Mac and Linux: tools.sh at <root>/daemon/gitleaks-<v>/bin/gitleaks; Windows: agentUvGh.ts at <root>\tools\gitleaks\bin\gitleaks.exe.
 * `npm run prepush` runs it (scripts/prepush.ts); the daemon never does.
 */
export const PINNED_GITLEAKS: PinnedTool = {
  version: '8.30.1',
  base: 'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1',
  assets: {
    'darwin-arm64': { file: 'gitleaks_8.30.1_darwin_arm64.tar.gz', sha256: 'b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5', inner: '' },
    'darwin-x64': { file: 'gitleaks_8.30.1_darwin_x64.tar.gz', sha256: 'dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709', inner: '' },
    'linux-x64': { file: 'gitleaks_8.30.1_linux_x64.tar.gz', sha256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb', inner: '' },
    'linux-arm64': { file: 'gitleaks_8.30.1_linux_arm64.tar.gz', sha256: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080', inner: '' },
    'win32-x64': { file: 'gitleaks_8.30.1_windows_x64.zip', sha256: 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e', inner: '' },
  },
};

/** Their folders in a Mac or Linux root's daemon folder (tools.sh ff_shellcheck_dir, ff_gitleaks_dir). */
export const DAEMON_SHELLCHECK_FOLDER = `shellcheck-${PINNED_SHELLCHECK.version}`;
export const DAEMON_GITLEAKS_FOLDER = `gitleaks-${PINNED_GITLEAKS.version}`;
