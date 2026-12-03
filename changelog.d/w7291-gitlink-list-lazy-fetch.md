- **The fence's submodule listing no longer lazy-fetches** (w7291): the whole-index `ls-files` the fence runs before a commit,
  stash or `add` now runs with `GIT_NO_LAZY_FETCH=1`, like the fence's other object reads. In a sparse partial clone it lists
  what the index holds and fetches nothing.
