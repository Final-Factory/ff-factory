- **Two more ways a failure was wrongly called false are closed** (w11789): an `ffu-lint` test that passed after a workflow,
  tool or doc changed (it reads those files), and a local run whose commit was not recorded, are now `unknown`.
