- **Making a machine's update bundle no longer holds the portal's main thread** (w10867). Its git calls, with the safety scan
  before each, still started there: about half a second a bundle, 3.0 and 3.5 s in two minutes of a rollout. They now start
  from the helper process like the portal's other programs.
