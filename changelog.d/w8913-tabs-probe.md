- `fffctl user probe --browser tabs` (w8913): a live check, in a real browser at a desktop and a phone size, that
  clicking a project tab (and the browser's back and forward) switches projects signed in and without reloading the page.
- The `master-view` browser probe and its CI test (e2e/masterProbe.spec.ts) pick the project with the All projects
  chat's "To" list and send through its shared composer (w8929, #2108), as the master view now works.
