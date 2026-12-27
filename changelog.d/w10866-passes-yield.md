- The portal's blocked-request check and its sandbox release pass no longer hold the event loop from start to end: they let
  other work in between requests and between their steps, and read each request or worker again before acting on it. Whole,
  they froze the portal for 1 to 2 s every few minutes (w10866).
