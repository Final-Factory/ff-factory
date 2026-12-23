- **Trunk holds no longer stick after the fix merges, or fire on a test that only fails now and then** (w10270): on
  2026-12-23 `ffu-trunk-4` held ffu's PR checks for 36 minutes over an intermittent hang, 33 of them after its fix had
  merged. A killed test program now counts under the test that hung; passes on the same trunk outweigh older failures, and
  such a test gets a fix request instead of a hold; a green fix that can merge means no hold; a merged fix clears the hold at
  the next look; one PR run goes through as a probe; and a hold with no new failure for 45 minutes lapses. The same for ffu
  and FinalFactory; mass merges are unchanged.
