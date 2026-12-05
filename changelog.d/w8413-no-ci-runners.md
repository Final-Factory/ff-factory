- **LothLaptop runs no CI runner** (w8413, lothsahn: "LothLaptop takes no build or test work. It shuts off (overheats)
  when our work runs on it"). `machine/noCiRunners.ts` NO_CI_RUNNERS names the machines that run none, in the daemon's code
  so no update's config heal raises them again; lothlaptop is the only one. There every runner start route is refused
  (RunnerEnv, the load gate after a hold, the host guard after a grow, RunnerPlace including a move under way, RunnerStart,
  RunnerAdopt), and a look 5 s after the daemon starts and every 10 minutes, for runners under the worker root, renames
  each runner's registration files with a `.no-ci-w8413` suffix, ends every Runner.Worker and Runner.Listener of a runner
  folder with its process tree (a job's build tools too), and reports, never changes, the scheduled tasks that start one
  (Task Scheduler keeps them on C:; with the registration set aside they connect nothing). Nothing is
  deleted; an operations runner and anything outside the install folder are left alone. Applies when LothLaptop's daemon
  next updates; until then its runners' logon tasks can start them under the old daemon, which an organization admin
  removing the four GitHub registrations (`ffu-lothlaptop-1..4`) closes. Docs: machines.md ("Machines that run no CI runner"). Tests: `machine/noCiRunners.test.ts`,
  `server/w7019RunnerMove.test.ts`, `machine/runnerAdopt.test.ts`.
