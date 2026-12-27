- **A confirmation goes after 3 seconds, always, and never lies over the menu** (w11644): "Sent to your orchestrator: it
  records your answer on …" could stay up for good. A toast was kept in its project's state, and its timer took it off
  the project then shown: answer a card, switch project tab, come back, and it stood there with no timer left. Toasts are
  now the page's own (`web/src/toasts.ts`): each confirmation has 3 s from when it appears whatever live updates, tab
  switches or a browser tab in the background do. An error, or a note that leaves something to do, stays with a Dismiss
  button. On a phone they show under the page's header and tabs, not over the menu button; a click goes through one at
  every width.
