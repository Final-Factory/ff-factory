- **Worker command checks read a command as the shell does** (w11665). Continued lines are joined, quoted folders keep their
  spaces, a `gh api` call is judged by its own path, and a push cannot take its branches from another command's output. A command
  with too many folders to look up is refused, with the way to split it. A check that hits an error of its own now refuses the
  call instead of letting it run; an owner's `guardErrors` setting ("warn") is the recovery switch and needs no deploy. A file a
  command only names is no longer taken for a script that calls GitHub in parallel, unless the program it is handed to may run it
  ([docs/github-authority.md](docs/github-authority.md#how-a-command-is-read-w11665)).
