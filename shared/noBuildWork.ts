// w8420: the computers that take no build or test work. No imports: light modules (server/machinePin.ts) read it.

/**
 * The machines that take no build or test work (w8420): no game-repo work (a game sandbox, its editor), no FFU work (an ffu
 * build slot), no timed or bench run, no game player or pair leg, no player build, no Live view, nothing that draws a window.
 * Read-only agent work (an agent slot, reading, no build, no test, no timing) still goes there. Placement, the capacity lines,
 * timed_place, timed_run, the ffu move offers, a room or away move and start_agent all read it. In code, not a machine record,
 * so no add_machine or update can lift it unsaid; lifting one is a PR that removes its line. LothLaptop: lothsahn's standing
 * rule (w8413, w8420): its four ffu runners and a placed game worker took it to 93-94% CPU and it shut off at 08:51Z on
 * 2026-12-05. Its CI runners are the daemon's (machine/noCiRunners.ts NO_CI_RUNNERS, w8413).
 */
export const NO_BUILD_WORK: Readonly<Record<string, string>> = {
  lothlaptop: 'lothsahn\'s standing rule: "LothLaptop takes no build or test work. It shuts off (overheats) when our work runs on it"; read-only agent work is fine (w8420)',
};

/** Why a machine takes no build or test work (w8420), or undefined when it takes it. */
export function noBuildWorkOf(m: { id: string } | string | undefined): string | undefined {
  const id = (typeof m === 'string' ? m : m?.id)?.toLowerCase();
  return id && Object.hasOwn(NO_BUILD_WORK, id) ? NO_BUILD_WORK[id] : undefined;
}
