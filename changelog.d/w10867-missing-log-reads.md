- **A culprit log GitHub no longer has is asked for once an hour, not every 3 minutes** (w10867). Eight ffu runs whose log
  answers 404 cost the portal about 80 gh calls each 15 minutes. A run that ended less than an hour ago, and any other
  failed read, is read again at the next look as before.
