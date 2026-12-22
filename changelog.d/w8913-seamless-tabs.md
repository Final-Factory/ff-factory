- **Project tabs switch in the page** (w8913). Ben: "when i click a tab the whole app seems to reload. it should be
  more like claude app and feel seamless switching between things." A click on a project tab no longer loads the
  page again. The tab bar stays, the project's saved copy is drawn at once and its live state follows. The browser's
  back and forward move between projects the same way, and each project reopens where it was left. A middle click
  still opens a tab in a new browser tab. Docs: docs/multi-project.md §8. Tests: e2e/projects.spec.ts,
  server/webBase.test.ts.
