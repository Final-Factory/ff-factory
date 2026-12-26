// w11553: a hub that serves no project of its own (docs/multi-project.md, H4) still holds the chats people had with their
// Final Factory orchestrator before that project moved to its own cell. They are kept to read; nothing sent there reaches
// the project. This is what such a chat says about itself: on its page, and to its orchestrator.

/** The project those chats were for: the hub's own one before the move (server/auth.ts HUB_PROJECT). */
export const MOVED_PROJECT = 'final-factory';

/** Where a project with a cell of its own is, under the hub's address. */
export const projectPath = (id: string): string => `/p/${id}/`;

/** The notice's words, for the page. */
export function movedChatNotice(name: string): string {
  return `${name} moved to its own portal. This is the old chat from before the move, kept to read: nothing written here reaches ${name}.`;
}

/** What the old chat's orchestrator is told, on top of its brief. */
export function movedChatBrief(name: string, id = MOVED_PROJECT): string {
  return [
    `# This chat is no longer ${name}'s (w11553)`,
    `${movedChatNotice(name)} Its orchestrator, requests, workers and records are now in the ${name} project, at ${projectPath(id)}.`,
    `- You do not speak for ${name}, and your tools here do not show its requests or workers: "no such session" or "no such request" here says nothing about them.`,
    `- If your person or a harness line brings ${name} work here, say in one line that it moved and where. Never answer it from what this portal shows or remembers; \`ask_project\` with "${id}" reaches its orchestrator for a fact.`,
  ].join('\n');
}
