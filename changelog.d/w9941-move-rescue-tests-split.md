- **The move rescue's tests stay under the Windows job's per-file cap** (w9941): `machine/moveRescueTips.test.ts` ran
  79-186 s on a Windows shard against the 180 s cap and turned an unrelated pull request red (#2369, run 50482404120). Its
  LFS and other-branch tests are now `moveRescueLfs.test.ts` and `moveRescueOthers.test.ts`, and `moveRescueTestKit.ts`
  builds each git fixture once per file and copies it, so no test spends about 2.4 s of git making its own. No test's
  assertions changed.
