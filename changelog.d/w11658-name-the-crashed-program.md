- **CI's crash stacks name the program that crashed, node's first** (w11658, lothsahn). A Linux unit shard also has cores from
  small programs (11 of `git` and 2 of `dash` measured on two shards), and `scripts/ci-crash-stacks.sh` printed only the first
  four cores, each read as if it were node: a crashed test file could have been left out. It now counts the crashes per program
  and prints up to six of node's stacks, then two of the others'.
