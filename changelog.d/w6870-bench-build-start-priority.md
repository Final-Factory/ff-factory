- **A build keeps the bench priority it started at** (w6870): the Unity slot arbiter records the run's priority in its
  grant, and an exclusive turn ranks a batch build by the higher of that and its worker's mark now, so a build started for
  an urgent request is not stopped by a high turn after its worker moves to a high request. The game repo's bench queue
  does the same for shared tickets. A pair-run leg that holds its side now counts one level up when the turn decides what
  to stop, as the Unity slot gate already counted it.
