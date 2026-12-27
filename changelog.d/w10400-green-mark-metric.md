- The CI page's ".ffu-green cache hit rate" no longer reads 0 % (w10400): a green mark restored for a pull request's repeat run
  now counts as found, and the rate covers only runs whose change had already passed. A run is called `recheck` only then
  too, not whenever its last commit merges main.
