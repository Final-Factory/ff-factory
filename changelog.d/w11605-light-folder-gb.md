- **A new light folder needs 1 GB above the disk warning line on Linux and macOS, not 3** (w11605, lothsahn): its tool caches
  link to the seed or clone its blocks (151 MB measured on biscuit). Windows keeps 3 GB, since a drive that is no Dev Drive
  still copies them in full. Docs: machines.md. Tests: `w11604LiftHold.test.ts`.
