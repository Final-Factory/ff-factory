- **A computer gets no more starts than its agent limit** (w11131, lothsahn). On 2026-12-24 seven workers were started within
  36 seconds on biscuit, limit 5: placement did not see starts its daemon had not reported yet, the send queue did, and held
  their first messages. Placement, `start_agent` and the send queue now use one count, with turns just sent, standing agents,
  agents only the daemon counts, and new workers still waiting for their first message. A start past the limit is refused and
  its request stays Queued for any computer. The setting `placementAgentCount` is gone: its "on" is how it always works now.
  Automatic starts, starts by hand and pair legs are held to it alike; one refused after its plan went stale stays Queued.
  A sent start counts for 5 minutes, not 2, until its daemon reports it. Limits are unchanged and no running agent is stopped. Docs: machines.md.
