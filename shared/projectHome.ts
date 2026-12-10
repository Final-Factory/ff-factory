// What a project's orchestrator page offers before a person has typed anything (w8938, docs/project.md): the suggestion
// chips under its heading, and the example in its Timers dialog. A project's own lines win (config `project.suggestions`
// and `project.timerExample`). With none set, Final Factory keeps its own, which name its specs, its tutorial, its Discord
// and FFBox; every other project gets lines any repository can answer, never the game's.
//
// The page applies the rule (OrchestratorView.tsx, Timers.tsx), not the server: one build of the page serves every
// project (web/src/base.ts), and a project's own server may be older than that page.
import type { ProjectView } from './types.ts';

/** Final Factory's own chips, as they were before w8938. */
export const FINAL_FACTORY_SUGGESTIONS: readonly string[] = [
  "What's running, and what needs me?",
  'Start work on spec 098',
  'Play the tutorial single-player and log the bugs',
  'Read the Discord forums and find bugs',
];

/** Any other project's chips: questions its orchestrator can answer on the project's first day and on its hundredth. */
export const PROJECT_SUGGESTIONS: readonly string[] = [
  "What's running, and what needs me?",
  'What changed since yesterday?',
  'What should I look at first?',
  'What can you do here?',
];

/** Final Factory's own standing job, as the Timers dialog named it before w8938. */
export const FINAL_FACTORY_TIMER_EXAMPLE = 'check FFBox for new desync PRs every hour';

/** Any other project's: a job a timer can hold (a daily time, server/timers.ts) and that needs nothing a project may lack. */
export const PROJECT_TIMER_EXAMPLE = 'tell me every morning at 9 what changed overnight';

/** What the rule reads of the project the page shows (AppState.config.project; web/src/brand.ts pageProject for a cell's tab). */
export type ProjectHome = Pick<ProjectView, 'custom' | 'suggestions' | 'timerExample'>;

/** The chips of a project's empty orchestrator chat. No project yet (the page is still loading) reads as Final Factory's, as before. */
export function homeSuggestions(p: ProjectHome | undefined): readonly string[] {
  if (p?.suggestions?.length) return p.suggestions;
  return p?.custom ? PROJECT_SUGGESTIONS : FINAL_FACTORY_SUGGESTIONS;
}

/** The standing job the Timers dialog offers as an example when an orchestrator has no timers. */
export function timerExample(p: ProjectHome | undefined): string {
  return p?.timerExample?.trim() || (p?.custom ? PROJECT_TIMER_EXAMPLE : FINAL_FACTORY_TIMER_EXAMPLE);
}
