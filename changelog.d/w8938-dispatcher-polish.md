- **The Dispatcher's six tabs fit beside the chat, and its empty tabs say so** (w8938: "a fast, smooth, sane experience
  with all the gaps filled"). Beside the orchestrator chat on a 1440 px desktop the Dispatcher's tab row is about 556 px
  wide and its six tabs ran 34 px over it: "Conversation" was cut and the row showed a "More tabs" arrow. A tab row
  narrower than 720 px now sets its tabs closer and reads "Waiting on input" as "Waiting", so all six show; the whole name
  stays in the tab's tooltip and for a screen reader, and a wider row (the pane by itself, a 1920 px desktop) is drawn as
  before. Where the row still scrolls (a phone), the selected tab now stands clear of the edge fade: one that was only
  "in view" could stand half under it. On a phone the pane's description is one line ("Everyone’s requests and who is on
  them."), not two. "Waiting on input" with nothing waiting shows one centred state, as the Waiting on you panel does (a
  check mark, "Nothing waits on input", one sentence), in place of a summary line, a heading with a zero and a second
  "nothing" line. On Spend, a section with nothing to show says so in one line where it showed a bare heading or an empty
  table's header, the period is picked in the app's select style, and a bar keeps 60 px beside a long note, where it
  shrank to nothing. Tests: `e2e/dispatcherTabs.spec.ts`.
