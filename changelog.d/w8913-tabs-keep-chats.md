- Switching back to a project tab shows its conversation at once instead of "Loading the conversation…": the page keeps
  each project's loaded chats while another tab is up and refreshes them in the background (w8913).
- `fffctl user probe --browser tabs` prints how long each tab switch took (its `measured:` lines), and fails if a tab
  opened again shows "Loading the conversation…".
