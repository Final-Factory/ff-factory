- **The live code-link test no longer passes or fails by timing** (w7212, asked by lothsahn): `linuxCode.test.ts`'s
  `readAcrossSwap` left its `go` flag in place after the first call, so the old-layout call's run found it at once and could
  read the code before the swap ("after ok", CI on #1751). Each call now makes its own flag in a new folder. Test only.
