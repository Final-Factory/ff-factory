- **Every project sees what every machine is doing, without seeing whose work it is** (w8913, stage S4, the machine
  census). A parent daemon's 15 s beat now carries its child daemons' occupancy (`projects` on `stats`: per project, the
  agents mid-turn there, its cap and reserve). Final Factory's placement counts those agents against the machine's agent
  cap (capFull, and each computer's mid-turn count in the dispatcher's pick), and `list_machines` gives agents a line of
  counts only, never another project's name. On the Machines view each person sees "Others: …": a project by name only
  with a grant to it, the rest summed as "other projects". Every 15 s the hub sends each cell the census
  (`PUT /internal/census`): every machine's facts (online, load, memory, disk, pause, the person playing there,
  noLoadTests) and every project's agent counts, with the grants and project names of that cell's own people only. A cell
  labels them per person the same way, lists the machines its project is not on in `list_machines`, and counts none of it
  against its own cap (the parent daemon enforces the machine's total). Nothing changes on a machine with no project
  assigned. Docs: docs/multi-project.md section 6 "As built (S4)". Tests: server/w8913MachineCensus.test.ts and a new
  case in machine/childDaemons.test.ts.
