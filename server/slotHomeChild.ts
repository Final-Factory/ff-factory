// Review w7400 (w7392): ensureSlotHome's writes in a slot home, run with the home as this process's working folder so a worker
// cannot swap the folder for a link while they run (server/claudeHome.ts inSlotHome, fillSlotHome). Prints one JSON line.
// w7646: also the daemon's sweep of stale stage folders (sweepSlotStages, `{ sweep: { workerDir, slots } }`), whose Windows
// labels run icacls once per folder and so never run in the daemon's own process.
// w11567: and a light project's homes, filled from the main root's plugins (fillProjectHomes, `{ project }`).
import { fillProjectHome, fillSlotHome, type ProjectHomeWork, sweepSlotStages, type SlotHomeWork } from './claudeHome.ts';

try {
  const arg = JSON.parse(process.argv[2] ?? '{}') as SlotHomeWork | { sweep: { workerDir: string; slots: string[] } } | { project: ProjectHomeWork };
  const did = 'sweep' in arg ? sweepSlotStages(arg.sweep.workerDir, arg.sweep.slots) : 'project' in arg ? fillProjectHome(arg.project) : fillSlotHome(arg);
  process.stdout.write(`${JSON.stringify({ did })}\n`);
} catch (e) {
  process.stdout.write(`${JSON.stringify({ error: (e as Error).message })}\n`);
}
