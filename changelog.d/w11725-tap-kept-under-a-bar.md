- **A tap is no longer lost when a notice bar appears under it** (w11725): "Connection lost", a restart pending or a token
  warning pushes the page down, and one that came between a tap's press and its release left the button without its click
  (the phone's Menu did not open, a dictation's Done did not stop it). The bars now keep their height while a finger or a
  mouse button is down, and take their room right after the click. This was also the cause of the WebKit failures of
  `ownerMachines.spec.ts` and `voice.spec.ts` in CI run 52143146781.
