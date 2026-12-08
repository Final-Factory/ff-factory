- **Project tabs, and every project's page at `/p/<id>/`** (w8913, stage S2b of docs/multi-project.md):
  - A login with two or more projects sees a tab per project across the top of the page, the current one lit. A tab is a
    plain link: Final Factory is `/`, another project is `/p/<id>/`. A login with one project sees no bar.
  - The hub serves each project's page from its own build. Until the cell proxy ships, another project's page says
    "<name> is not running".
  - Every URL the page builds goes through `web/src/base.ts`. `server/webBase.test.ts` fails on a new absolute `/api`,
    `/ws`, `/live` or `/mcp` URL, except the hub's own routes (`HUB_PATHS`).
  - Each project keeps its own saved page, drafts and meter settings. Final Factory's keys are unchanged, and a project
    no longer listed loses its keys.
  - The CSP names `/assets/`, `/voice-tap.js` and `/sw.js` by path instead of `'self'`, and a notification click opens
    its own project's page.
  - Final Factory's page is unchanged for a login that holds Final Factory alone.
  - Tests: `webBase.test.ts`, `webStatic.test.ts`, `pageCache.test.ts`, `e2e/projects.spec.ts`.
  - A login with one project that is not Final Factory (Scott, Wingman only) goes straight to that project's page.
