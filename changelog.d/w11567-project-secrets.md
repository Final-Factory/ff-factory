- The worker program keeps the secret values it masks, and the key that signs its agents' calls, per project. A key file it cannot
  read is no longer replaced by a new one, which had shut every running agent out of slots and tickets (w11567).
