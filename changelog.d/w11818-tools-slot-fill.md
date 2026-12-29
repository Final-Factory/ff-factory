- **The agent tools publish fills the sandbox slots' Claude Code homes again, and says so when it cannot** (w11818,
  lothsahn). The step runs from `<root>/daemon/src`, which has no `node_modules`, and its background-check thread had come to
  import the Claude Agent SDK (`startChecksThread.ts` > `usageHistory.ts` > `logRedact.ts` > `secrets.ts` > `usage.ts`), so
  every slot failed with "Cannot find package '@anthropic-ai/claude-agent-sdk'" while the rollout read ok. The account
  environment helpers `secrets.ts` needs are now in `server/accountEnv.ts`, which imports no package. The step prints
  `Agent tools slots: N of M filled`, and a machine where half or more failed is reported as `SLOTS NOT FILLED`.
  `server/w11818NoPackages.test.ts` runs the slot fill from a tree without packages. Docs: worker-install.md, ops-worker.md.
