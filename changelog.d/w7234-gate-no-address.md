- **A daemon link with no address is no lockout** (w7234): a connection that closed before the tailnet gate read it (Node
  clears its address once a socket is destroyed) was logged "refused link /machine from :" and alerted as a machine
  locked out by machineLinkTailnet, while every daemon linked from its tailnet address and only dropped because the portal
  was stalled. It is still not served, and is logged as closed, never as a refusal of its machine. The gate stays enforce.
