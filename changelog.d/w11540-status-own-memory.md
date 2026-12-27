- **`fffctl cell status` shows a project portal's own memory apart from the file cache** (w11540): it printed only the total,
  which counts file cache the kernel takes back when programs need room, so a healthy portal looked close to its cap. It now
  gives own memory (`anon`), the file cache and the total on lines of their own, and an act-now line, two thirds of the cap,
  that is about own memory alone. fff-health's line before it restarts the main portal names the same two. No alert goes by a
  memory reading: they go by a portal that is down or killed. Needs a portal deploy.
