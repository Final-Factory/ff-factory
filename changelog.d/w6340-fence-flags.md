- **`machine_update` takes `editor_fence` and `worker_pref_fence`** (w6340, w5659; lothsahn's lockout rule). `ops_worker`
  `machine_update editor_fence true|false` sets daemon.json `editorFence`, the sandbox editors' fence, on every OS (true enforces:
  macOS Seatbelt, Linux Landlock, Windows Low; false turns it off; unset carries daemon.json's, else the OS's own). `worker_pref_fence
  true|false` sets `workerPrefFence`, which refuses macOS fenced workers' and sandbox editors' preference writes (cfprefsd); macOS
  only, refused for a Windows or Linux machine, and `false` is the recovery. Each goes by the daemon link and by ssh (install.sh
  `--editor-fence`, `--worker-pref-fence`; install.ps1 `-EditorFence`), `false` named on the wire and never dropped as unset, and
  anything but `true` or `false` is refused. Turning either on needs lothsahn's go. Under `machine_config enforce` the flag wins over the
  file's value and the file is written back from daemon.json. Docs: ops-worker.md, machine-config.md. Tests: `worker-install.test.ts`,
  `linkJob.test.ts`, `opsWorker.test.ts`, `w7007MachineUpdateSwitches.test.ts`, `machineConfigEnforce.test.ts`.
