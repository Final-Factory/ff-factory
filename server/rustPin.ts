/**
 * The rustup and the one Rust toolchain the installer places beside the worker's node, uv and gh (w7004; lothsahn,
 * 2026-11-30: "Have the installer place a pinned rustup on every machine, whether it has a rust slot or not. Just standard
 * toolkit"), with no imports (gitLfsPin.ts says why a pin file stays import-free).
 *
 * Warn-only for now: placed on every install and update, hash-checked, and reported by the baseline probe (rustc and cargo),
 * so the drift check covers them; nothing is put on a PATH and the slots' own Rust handling (ffu-slot, CARGO_HOME) is
 * unchanged. Mac and Linux: scripts/worker/tools.sh ff_place_rust puts it at <root>/daemon/rust-<toolchain> (its pins are
 * tied to these by scripts/worker/tools.test.ts); Windows: server/agentRust.ts, at <root>\tools\rust.
 *
 * Each digest is the SHA-256 of that target's rustup-init, pinned 2026-11-30 (w7004).
 *
 * The folder holds bin/rustup(.exe) (the downloaded rustup-init, renamed: rustup is that one binary) and rustup/ (RUSTUP_HOME,
 * holding toolchains/<toolchain>-<triple>/bin/rustc and cargo). The installer never runs rustup-init's own installer mode:
 * on Windows that writes an Uninstall entry in the user's registry, outside the root.
 */
export interface PinnedRustupAsset {
  /** The Rust host triple of the build: its folder in the download URL, and the toolchain folder's suffix. */
  triple: string;
  sha256: string;
}

/** `<process.platform>-<process.arch>`, for the builds Final Factory runs on. */
export type RustTarget = 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'linux-arm64' | 'win32-x64';

export interface PinnedRustup {
  version: string;
  /** The release's download folder; each asset's `<triple>/<file>` follows. */
  base: string;
  /** The downloaded file's name on Mac and Linux, and on Windows. */
  file: string;
  fileWin: string;
  assets: Record<RustTarget, PinnedRustupAsset>;
}

/** rustup 1.29.3 (static.rust-lang.org/rustup/archive/1.29.3/<triple>/rustup-init). */
export const PINNED_RUSTUP: PinnedRustup = {
  version: '1.29.3',
  base: 'https://static.rust-lang.org/rustup/archive/1.29.3',
  file: 'rustup-init',
  fileWin: 'rustup-init.exe',
  assets: {
    'win32-x64': { triple: 'x86_64-pc-windows-msvc', sha256: '38027d51d69a5d05493627a0634dbea52d6cd793c8f072d2373d3f4163eec7db' },
    'darwin-arm64': { triple: 'aarch64-apple-darwin', sha256: '63752a1919a3a4793173ec70f8f212621a7ce38ba6a246095984482f4de20f9f' },
    'darwin-x64': { triple: 'x86_64-apple-darwin', sha256: 'bc107f1fb0228de7fa32413c89c1b305cea9cd256e94b01150cd054128145429' },
    'linux-x64': { triple: 'x86_64-unknown-linux-gnu', sha256: 'b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55' },
    'linux-arm64': { triple: 'aarch64-unknown-linux-gnu', sha256: '9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282' },
  },
};

/**
 * The toolchain: 1.94.0, the channel Final-Factory/ffu's rust-toolchain.toml pins, the minimal profile with clippy and
 * rustfmt. Installed by `rustup toolchain install <toolchain> --profile minimal -c clippy -c rustfmt --no-self-update` and
 * made the default, in a RUSTUP_HOME and CARGO_HOME of the stage's own.
 */
export const PINNED_RUST = {
  toolchain: '1.94.0',
  profile: 'minimal',
  components: ['clippy', 'rustfmt'],
} as const;

/** Its folder's name in a Mac or Linux root's daemon folder (tools.sh ff_rust_dir). */
export const DAEMON_RUST_FOLDER = `rust-${PINNED_RUST.toolchain}`;

/** The toolchain's folder in RUSTUP_HOME/toolchains for a target: `1.94.0-x86_64-pc-windows-msvc`. */
export const rustToolchainFolder = (target: RustTarget): string => `${PINNED_RUST.toolchain}-${PINNED_RUSTUP.assets[target].triple}`;
