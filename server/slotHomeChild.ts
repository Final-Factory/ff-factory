// Review w7400 (w7392): ensureSlotHome's writes in a slot home, run with the home as this process's working folder so a worker
// cannot swap the folder for a link while they run (server/claudeHome.ts inSlotHome, fillSlotHome). Prints one JSON line.
import { fillSlotHome, type SlotHomeWork } from './claudeHome.ts';

try {
  process.stdout.write(`${JSON.stringify({ did: fillSlotHome(JSON.parse(process.argv[2] ?? '{}') as SlotHomeWork) })}\n`);
} catch (e) {
  process.stdout.write(`${JSON.stringify({ error: (e as Error).message })}\n`);
}
