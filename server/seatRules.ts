// w6931: what start_agent says when the kind of place a start names does not fit what the request needs of a computer
// (w1098: a game sandbox, or an agent slot only, which starts in a new light agent folder where the daemon makes them, w5924).
// w5403 (LothLaptop's fence checks, which need the Unity editor and the slot player) was guessed "agent" at filing because
// its brief named ff-factory early; the dispatcher named the FREE game sandbox lothlaptop/slot1 three times, and each start
// went to a new light folder without a word, where the editor tool refused it. A start now places a worker where it names,
// or says why not and how to get each place.
import type { WorkItem } from '../shared/types.ts';

/** How a request came to need what it needs, in a few words (its log's w6931 mark, else as filed). */
export function needsHow(w: Pick<WorkItem, 'needs' | 'log'> | undefined): string {
  if (!w) return 'work started without a request is game work';
  const said = [...(w.log ?? [])].reverse().find((l) => l.includes('said outright (w6931'));
  if (said) return `marked so since: ${said.replace(/^\S+\s+/, '').slice(0, 120)}`;
  if (!w.needs) return 'game, the default';
  return `marked needs ${w.needs} when it was filed (w1098: from its repo, or guessed from its title and brief), and nothing changed it since`;
}

/** Agent-only work started into a FREE game sandbox named outright: refused, with the way to each place. */
export function agentInGameSandbox(id: string | undefined, how: string, sandbox: string, machine: string): string {
  const it = id ?? 'this work';
  return (
    `${it} needs an agent slot only (${how}), so it does not start in the game sandbox ${sandbox}: it would start in a new light agent folder on ${machine}, ` +
    `with no Unity editor, no slot player and no game tree (w5924), and nothing was started (w6931). ` +
    `If it needs any of those (the editor or Unity MCP tools, a player, a build, the game repo), mark it so first: decide_work with id "${id ?? '<id>'}", seat "game" and a note saying why (no action), ` +
    `then start_agent again with sandbox "${sandbox}". If an agent slot is enough, start it with machine "${machine}" and no sandbox: it gets a new light agent folder there.`
  );
}

/** Game work started into a light agent folder named outright: refused. */
export function gameInLightFolder(id: string | undefined, folder: string): string {
  return (
    `${id ?? 'This work'} needs a game sandbox, and ${folder} is a light agent folder (w5924): no Unity editor, no slot player and no game tree, so game work never starts there (w6931). ` +
    `Start it in a FREE game sandbox (list_sandboxes), or queue it (decide_work queue) when none has room. If it truly needs only an agent slot (work in another repository, in its own clone), mark it so first: decide_work seat "agent".`
  );
}
