- **A project's portal shows its computers' CI runners as they are now** (w11634, lothsahn). Final Factory's portal still showed
  the runner states copied from the main portal the evening it moved (LothLaptop's as "stopped by the hold", with a time and no
  date), and nothing ever refreshed them: a project's daemon does not manage runners, so it reported none. The main daemon now
  hands its last look, plan and hold to the project's daemon, which passes them on. A reading over 15 minutes old says
  `OLD READING` with its age, times carry their date, and placement no longer counts jobs from an old reading. A project's
  portal sends no runner plan or hold and refuses to set a count: the main portal does that. Docs: multi-project.md, machines.md.
