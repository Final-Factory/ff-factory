// The per-machine cap on parallel rustc and linker jobs (w5768, lothsahn: "make sure that capping parallel rustc linker jobs
// is a worker parameter and then configured (not a manual one-off environmental change to biscuit)"). daemon.json
// `rustBuildJobs` is a whole number from 1 to 256; absent means unset, which gives cargo's own default and puts nothing into
// a worker's environment. Set through `ops_worker machine_update rust_build_jobs` (docs/worker-caps.md).
//
// CARGO_BUILD_JOBS is cargo's own cap. FF_RUST_BUILD_JOBS is the name FFU's build_gate.py reads for its linker-thread cap.
// Neither is hashed by sccache (machine/compileCache.ts cargoVarUnhashed covers CARGO_BUILD_*), so this does not disturb the
// compile cache and is deliberately not part of its cargoEnv.

export const RUST_BUILD_JOBS_MAX = 256;

/** The value daemon.json (or a flag) holds, when it is a usable cap: a whole number from 1 to 256. Anything else is unset, never an error. */
export function rustBuildJobsOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= RUST_BUILD_JOBS_MAX ? v : undefined;
}

/** The environment variables every worker and agent the daemon starts gets for `rustBuildJobs`: both when it is set, neither when it is not. */
export function rustBuildJobsEnv(cfgValue: unknown): Record<string, string> {
  const n = rustBuildJobsOf(cfgValue);
  return n === undefined ? {} : { CARGO_BUILD_JOBS: String(n), FF_RUST_BUILD_JOBS: String(n) };
}
