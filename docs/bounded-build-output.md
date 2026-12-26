# Bounded Build Output (Standing Fleet Policy — w9594)

Every build-output location across both projects (**FinalFactory / Unity** and **FFU / Rust**) and every machine (**BEAST**, **LothDesktop**, **LothLaptop**, **biscuit**, **m3**, **m5**, and **FFBox**) has a documented upper bound and automatic enforcement without manual intervention.

**Standing slowdown policy (lothsahn, 2026-12-17, w9594):**
- Clean-ups costing **<= 5%** build or test time (measured on the same machine before and after) ship automatically.
- Clean-ups costing **> 5%** require explicit approval with GB saved vs. seconds lost.
- **Release and player builds keep 100% of their performance** (no compiler/profile regressions).

---

## 1. Fleet-Wide Enforcement Defaults (Daemon Rollout Switches)

All four proven cleanup switches default to **`on`** in `shared/machineStandard.ts` (`FLAG_DEFAULTS` and `HEAL`) and heal automatically on every machine update (instant rollback via `--<flag> off|warn`):

| Switch (`daemon.json`) | Default | What It Bounds | Trigger |
|---|---|---|---|
| `ffuTakeSweepMode` | `on` | `ffu-sandboxes/slotN/target` stale units + idle `debug/incremental` | On every `ffu-slot take` hand-over (1 h window; narrows to 15 min over 16 GB) |
| `ffuFirstSweepMode` | `on` | Held/idle `ffu-sandboxes/slotN/target` stale units & over-cap trims | First step of every periodic cleanup pass (also skips duplicate `ffuSlotTargets` walk in `cap`) |
| `deadSlotCacheMode` | `on` | Dead/idle light-folder (`agentN`) caches in `<root>/cache/slots` | Every 10-min slot-cache tick + early cleanup step (2 h untouched) |
| `runnerTargetMode` | `on` | Idle FFU CI runner targets (`ffu-runners/*/_work/*/target`) | Periodic cleanup (48 h window, 24 GB cap) + low-pass prune on untagged targets (1 h window) |

---

## 2. Unity (FinalFactory) Build-Output Bounds

| Location | Machines | Upper Bound | Enforcement Trigger | Mechanism |
|---|---|---|---|---|
| `<sandbox>/Library/BuildCache` | All game machines | 2 GB + newest build | Sandbox release + hourly cleanup | `server/cacheTrim.ts` (`trimLibraryCaches`) |
| `<sandbox>/Library/BurstCache/<target>` | All game machines | Keep 2 player builds | Sandbox release + hourly cleanup | `server/cacheTrim.ts` (`trimLibraryCaches`) |
| `<sandbox>/Library/BurstCache/JIT` | All game machines | 14 d atime; 8 GiB cap on `noatime` drives (w9563) | Hourly cleanup | `server/cacheTrim.ts` (`idleJitEntries`) |
| `<seed>/Library/{BuildCache,BurstCache}` | All game machines | 2 GB `BuildCache` + keep 2 Burst builds | Every cleanup pass prelude | `machine/daemon.ts` (`trimSeedLibrary`) |
| `<sandbox>/Builds/` & `.nightly-builds/` | All game machines | `cache/` keep 2 (1 on release); `wNNN` 24 h after close; `<sha>` 2 d; `bench*` 2 d; unattributed 14 d (w9594) | Sandbox release + daily/low `stale` pass | `server/staleOutput.ts`, `server/installLeftovers.ts` |
| `<sandbox>/Temp/` & `<sandbox>/Logs/` | All game machines | `Temp/` 6 h; `Logs/` files & subdirs 14 d (w9563) when editor stopped | Daily/low `stale` pass + editor launch | `server/staleOutput.ts`, `machine/sandboxes.ts` |
| `<root>/players/slot*` | All game machines | 24 h unleased (15 min low pass) | Hourly `own` step | `server/ownLeftovers.ts` (`planPlayerSlots`) |
| `<root>/player-cache/` | All game machines | `playerCacheMode` on (default everywhere except m5, w11366): the 3 used last until unused for 72 h, the others for 24 h (60 min low), nothing in use (w11176). warn (default on m5: Ben's hold) or off: keep newest 8 entries; older untouched 24 h (15 min low) (w9594) | Daily/low `stale` pass + `player_cache.py` | `server/playerCacheRule.ts`, `server/installLeftovers.ts` (`player-cache-old`) |
| `<root>/steam-lobby-gate/{builds,runs}` | All game machines | Keep 2 builds + newest run / 3 d (w9563) | Daily/low `stale` pass | `server/installLeftovers.ts` |
| `<root>/nightly`, `nightly-history`, `timing` | All game machines | Keep 2 builds, runs/logs 3 d, timing builds 24 h | Daily/low `stale` pass | `server/installLeftovers.ts` |
| `<root>/cache/slots/*` & seeds | All machines | Dead `agentN` caches 2 h (`deadSlotCacheMode: on`); seeds capped 5 GB → 4 GB; `uv cache prune` daily | 10-min `SlotCaches.tick()` + cleanup pass | `machine/slotCaches.ts`, `machine/sharedCaches.ts` |
| Unity CI workspaces (`Library`, `Temp`, `Builds`, `Logs`) | **FFBox** | 40 GiB tmpfs destroyed at job end; `/opt/ffcache` 250G ZFS quota (keep 10 entries) | Container teardown + 15-min `reap.sh` | `Final-Factory/ffbox` (`ci_lane.py`, `reap.sh`) |

---

## 3. FFU (Rust) Build-Output Bounds

| Location | Machines | Upper Bound | Enforcement Trigger | Mechanism |
|---|---|---|---|---|
| `ffu-sandboxes/slotN/target` | All FFU machines | 16 GB/slot cap (stale-unit graph sweep 48 h → 15 min); released slots 1 h window; idle 7 d whole | `ffu-slot take` (`ffuTakeSweepMode: on`), cleanup `firstSweep` (`on`), 5-min `FfuBusyRetry` | `machine/ffuSlotTakeSweep.ts`, `server/installLeftovers.ts` |
| `ffu-sandboxes/slotN/target/debug/incremental` | All FFU machines | Deleted after 15 min idle (slots build with `CARGO_INCREMENTAL=0`) | `ffu-slot take` + periodic cleanup | `machine/ffuSlotTakeSweep.ts`, `server/installLeftovers.ts` |
| `ffu-runners/*/_work/*/target` | **BEAST**, **LothDesktop**, **biscuit** | **CI post-job**: 20 GB (12 GB BEAST), 7 GB when drive <30 GB (40 GB BEAST); **Daemon**: 24 GB cap (48 h → 15 min) + 1 h low-pass prune | Every CI job end (`keep_target.sh end`) + periodic/low daemon pass (`runnerTargetMode: on`) | `ffu/tools/ci-runners/keep_target.sh`, `server/installLeftovers.ts` |
| `ffu-runners/*/_work` non-target outputs | **BEAST**, **LothDesktop**, **biscuit** | `lavapipe-captures`, `warp-captures`, `crosscheck-out/in`, `out`, `target/*/incremental` deleted at job end; `_work` whole at 14 d idle or `< diskCriticalGB` | CI job end (`keep_target.sh end`) + daemon `ffu-runner-work` | `ffu/tools/ci-runners/keep_target.sh`, `server/installLeftovers.ts` |
| `CARGO_HOME` (`cache/cargo`, `cache/ffu-shared/cargo`, `cache-medium/cargo`, `ffu-sandboxes/slotN/cargo`, `ffu-runners/cargo`) | All machines | 4 GB/home (8 GB shared) — prunes `registry/cache`, `registry/src`, `git/checkouts` untouched > 14 d down to 75% (w9594) | Daily/low daemon cleanup pass | `server/installLeftovers.ts` (`cargo-home-cap`) |
| `sccache` (`cache/sccache`, `cache/ffu-shared/sccache`, FFBox `/opt/ffcache/compile`) | All machines + FFBox | 10 GB default (40 GB shared / FFBox LRU every 10 min → 90%) | `SCCACHE_CACHE_SIZE` + CI `rust-cache.sh` + FFBox `ffcompilecache.py` | `machine/compileCache.ts`, `Final-Factory/ffbox` |
| FFU CI workspaces on FFBox | **FFBox** | 40 GiB tmpfs destroyed at job end; `/opt/ffcache` ZFS quota | Container teardown + 15-min `reap.sh` | `Final-Factory/ffbox` (`ci_lane.py`) |
| Agent temp `tmp/ffa-*` | All machines | 8 GB cargo target cap (0 GB if holding ffu slot), 40 GB Library cap, 2 GB output cap; closed sessions 30 min | `SessionSweeper` (30 s) + hourly `cap` + daily `stale` | `server/sessionSweep.ts`, `server/installLeftovers.ts` |

## Reading the free-space figure (w9602)

A clean-up pass's "N GB free on disk" is the fullest of the watched paths (home, repo, sandbox root), now named in the line as "(the volume of <path>, the fullest one watched)". On a Windows machine whose install folder is on F: this is often C: (the home folder): BEAST's "179.1 GB free" baseline for w9594 was C:, not F:. To judge build-output growth on F:, read F: itself (the machine's usage history), not the clean-up figure.
