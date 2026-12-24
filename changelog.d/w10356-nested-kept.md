- **Clean-up frees `compat-base` beside a running FFU test, and says why it left a nested build folder** (w10356). On a low disk,
  `compat-base`, `deploy-base` and `sim-switch-b` inside an FFU slot's target each now wait only for their own users. Before, a
  test run in any slot that compiled or ran `sim_switch` or `rolling_deploy` kept all three, though only
  `tools/check_snapshot_compat.sh` uses `compat-base`. The pass also names the process that kept one, beside the slot's own kept
  line, where it said nothing. Docs: ffu-sandboxes.md.
