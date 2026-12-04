- **An elevated update's ownership step no longer walks the whole worker root once per loose file** (w8015, lothsahn).
  `giveTo` (scripts/worker/worker.ts) passed icacls `/T` for every entry. For a file, `/T` gives every file of that name
  anywhere under the file's folder, so each loose file in the root (root.json, checkout-pin.json, a stray log) cost a walk
  of the whole root, sandboxes and seed included. On LothDesktop that took hours. A missing file's name walks too, and
  exits 0. Folder walks also went through junctions (measured on BEAST: `/L` does not stop it). Now `givePlan` gives a
  file without `/T` and gives a link nothing. It walks a folder in Node first: a folder with no link under it is one
  `/T`, and a folder with a link is given entry by entry, leaving the links out. Tests: `giveList.test.ts`.
