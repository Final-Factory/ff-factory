- **A project's cell reaches GitHub with its own vault** (w11565, lothsahn). A cell's account has no GitHub login, so its
  base clone was never fetched after the move and its orchestrator memory never pushed. Its fetches and pushes now use the
  GitHub token in its own vault, and it refreshes its own base clone every 15 minutes. Its memory goes to a branch of its
  own, `cell/<project>`, beside the main portal's. A portal says so once when its base clone has not been fetched for an
  hour. A merge on green the portal was stopped in is finished at the next start, the worker's report included. Only Final
  Factory's own portal polls the CI of ffu and FinalFactory; the main portal beside it no longer does.
