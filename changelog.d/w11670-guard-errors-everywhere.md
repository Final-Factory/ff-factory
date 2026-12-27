- **Every tool-call check refuses the call when the check itself breaks** (w11670): now also the Unity editor's queue, the
  orchestrators' checks and the operations worker's. The recovery switch is the same `guardErrors` setting; orchestrators and the
  operations worker hear it at their next call, and a broken check cannot stop an orchestrator from changing it
  ([docs/worker-fence.md](docs/worker-fence.md#an-error-in-the-guard-itself-w11665)).
