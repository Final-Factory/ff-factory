- **CONTRIBUTING.md says how to run the e2e specs and `npm run perf` beside other workers** (w8985): Playwright outside
  CI reuses another worker's server on 8791-8798 and tests its build; run with `CI=1` and a config on free ports, rebuild
  `web/dist` first, and run a page's e2e specs before pushing a change to its words. The perf mock's port is 8799
  (`--port`).
