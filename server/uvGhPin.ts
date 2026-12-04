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
 * Google's Antigravity CLI (`agy`) 1.5.23 (w8014): the release archives of github.com/google-antigravity/antigravity-cli,
 * each digest read from GitHub's own asset digest for the release on 2026-12-03 and the Linux x64, Mac arm64 and Windows x64
 * archives downloaded, hashed and listed then. Each holds one program at its top, `antigravity` (`antigravity.exe` on
 * Windows); Google's own installer (antigravity.google/cli/install.sh) copies it to `agy`, and so do we, at `bin/agy`
 * (`bin\agy.exe`). Mac and Linux: tools.sh at <root>/daemon/agy-<v>; Windows: agentUvGh.ts at <root>\tools\agy. The CLI
 * updates itself in the background where it can write its own file: the installer puts the pinned one back at each update.
 */
export const PINNED_AGY: PinnedTool = {
  version: '1.5.23',
  base: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.23',
  assets: {
    'darwin-arm64': { file: 'agy_cli_mac_arm64.tar.gz', sha256: '98bd322ad95bb05f874082d401d6948ccc1cf653333b4c3e9e0235f4f51da407', inner: '' },
    'darwin-x64': { file: 'agy_cli_mac_x64.tar.gz', sha256: 'c71caa59a73d76a3fe06062dfed8ed3772366f76716d70f3933aadc109a7650f', inner: '' },
    'linux-x64': { file: 'agy_cli_linux_x64.tar.gz', sha256: 'c393f8dbcfc97c1b240b7475500ae18779e84036169b388fabd13f19e29f955c', inner: '' },
    'linux-arm64': { file: 'agy_cli_linux_arm64.tar.gz', sha256: 'ddfafac9ff4370d5d47b62ce941c54489c2baa3d9dfce941807abe98102e9bd9', inner: '' },
    'win32-x64': { file: 'agy_cli_windows_x64.zip', sha256: 'f5980634f1ffcc7aa34866be57464ba2e5541a3540320b24d45175f869957b15', inner: '' },
  },
};

/** Its folder in a Mac or Linux root's daemon folder (tools.sh ff_agy_dir). */
export const DAEMON_AGY_FOLDER = `agy-${PINNED_AGY.version}`;
