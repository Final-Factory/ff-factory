- **LothLaptop runs no CI runner** (w8413, lothsahn: "LothLaptop takes no build or test work. It shuts off (overheats)
  when our work runs on it"). `machine/noCiRunners.ts` NO_CI_RUNNERS names the machines that run none, in the daemon's code
  so no update's config heal raises them again; lothlaptop is the only one. There every runner start route is refused
  (RunnerEnv, the load gate after a hold, the host guard after a grow, RunnerPlace including a move under way, RunnerStart,
  RunnerAdopt), and a look 5 s after the daemon starts and every 10 minutes disables the scheduled tasks that start a
  runner, ends every Runner.Listener and Runner.Worker that runs from a runner folder, and renames each runner's registration files under the worker root
  with a `.no-ci-w8413` suffix. Nothing is deleted; an operations runner is left alone. Applies when LothLaptop's daemon
  next updates. The four GitHub registrations (`ffu-lothlaptop-1..4`) stay, offline, until an organization admin removes
  them. Docs: machines.md ("Machines that run no CI runner"). Tests: `machine/noCiRunners.test.ts`,
  `server/w7019RunnerMove.test.ts`, `machine/runnerAdopt.test.ts`.
