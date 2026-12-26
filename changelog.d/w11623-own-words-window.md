- **Every gate on a person's quoted words reads the full 72 hours, and a refusal says why** (w11623): after w11613, a
  conditional decision, `grant_bench_turn`, `clear_crash_hold`, a card review's quote and an owner's load-test yes still
  looked only at the chat's last 400 or 4,000 events, a long turn lost the message that opened it, and a chat kept only
  its last 20 routed messages' words. A refused quote is now told apart: not found, or found but older than 72 hours.
