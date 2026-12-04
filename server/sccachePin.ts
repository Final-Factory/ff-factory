/**
 * The sccache the installer places for the shared Rust compile cache (w7864; docs/ffu-sandboxes.md "The compile cache"), with
 * no imports (gitLfsPin.ts says why a pin file stays import-free). Placed by server/agentSccache.ts on every OS, at
 * <root>/tools/sccache-<version>/, hash-checked, from `worker.ts tools`.
 *
 * v0.20.1, not v0.19.0: 0.19.0 hashed CARGO_TARGET_DIR into its keys, so no two slots ever hit each other's entries
 * (mozilla/sccache 03377355 fixed it in 0.20). Each digest was checked on 2026-12-03 against the publisher's own `.sha256`
 * file for the release, every archive was downloaded and hashed then, and its layout read (the `inner` fields below).
 * The Linux builds are the musl ones: they need no particular glibc.
 */
import type { PinnedTool } from './uvGhPin.ts';

export const SCCACHE_VERSION = '0.20.1';

/** Each archive holds sccache-v0.20.1-<triple>/ with sccache (sccache.exe on Windows), LICENSE and README.md. */
export const PINNED_SCCACHE: PinnedTool = {
  version: SCCACHE_VERSION,
  base: `https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}`,
  assets: {
    'darwin-arm64': { file: 'sccache-v0.20.1-aarch64-apple-darwin.tar.gz', sha256: 'd2658c9a24bab25a24fdc1917cb5b614b7c20a4ce8f363e5303d37b7e699d5ec', inner: 'sccache-v0.20.1-aarch64-apple-darwin' },
    'darwin-x64': { file: 'sccache-v0.20.1-x86_64-apple-darwin.tar.gz', sha256: '9e828824e52e12bd9c164859e893f0fb344cb3811faf7ea708f3c718d108c100', inner: 'sccache-v0.20.1-x86_64-apple-darwin' },
    'linux-x64': { file: 'sccache-v0.20.1-x86_64-unknown-linux-musl.tar.gz', sha256: 'c9f6c5a3ae84d9da0956b28c357a365827bda33f3383647fc0b67484c74a5ea9', inner: 'sccache-v0.20.1-x86_64-unknown-linux-musl' },
    'linux-arm64': { file: 'sccache-v0.20.1-aarch64-unknown-linux-musl.tar.gz', sha256: '505324daad5fcbb1a3cab5d57d26ef42baf4d10b236df7de93a008196f1f2230', inner: 'sccache-v0.20.1-aarch64-unknown-linux-musl' },
    'win32-x64': { file: 'sccache-v0.20.1-x86_64-pc-windows-msvc.zip', sha256: 'ca500a01139e9af8d5f5a5e69b6a0dd941ed79ed3399a91cc35bba484fe732fa', inner: 'sccache-v0.20.1-x86_64-pc-windows-msvc' },
  },
};

/** Its folder in `<root>/tools`, and the stamp beside it (`<folder>.json`). */
export const SCCACHE_FOLDER = `sccache-${SCCACHE_VERSION}`;
