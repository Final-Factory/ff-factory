- **Merge-on-green accepts pull requests a worker took over or shares across held requests** (w11343, lothsahn). On
  2026-12-25 04:34Z, worker 67d68639 (taking over w10906 and its four grouped FFU fixes from worker a4fb23aa on m5) was
  refused on Final-Factory/ffu#3546 because its head branch carried the grouping request id `w11297-power-links` rather
  than `w10906`. `server/mergeOwner.ts` and `Orchestrators.mergeOwnerOf` now also accept a non-fork, non-shared PR when
  FF Factory's own trusted records link it to a request the worker currently holds: a branch carrying another held request
  id, a held request's source branch, an earlier worker's released sandbox branch (game repo), a ledger PR linked by
  `via: 'worker' | 'branch'`, or an earlier worker's CI wait (active gate, `keptMergeReport`, or stamped log entry before
  the parenthesized `what` text, excluding the calling worker's own waits). Unrelated PRs, forks, shared branches, and
  editable PR title/body links (`via: 'line' | 'title'`) stay refused. Both armed and refused `merge_on_green` checks are
  logged to the portal journal. Tests: `mergeOwner.test.ts`, `orchestratorsGates.test.ts`.
