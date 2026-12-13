// What a sandbox or machine is called on screen. Its id (the folder, Unity project and Library name)
// is historical and reads like a task, so the label (what it is doing now) is the name; the id is only
// the slot it lives in.

/** A label that means "free": empty or "unused". */
export function isUnused(purpose: string | undefined): boolean {
  const p = (purpose ?? '').trim().toLowerCase();
  return !p || p === 'unused';
}

/** The name to show: the label, or "Unused". */
export function displayName(x: { purpose?: string }): string {
  return isUnused(x.purpose) ? 'Unused' : x.purpose!.trim();
}

/**
 * A computer's name: its own (LothDesktop), else its id; never its label, which can read "Unused" (w8985). The label
 * says what it is doing, so it goes beside the name, not in its place.
 */
export function computerName(m: { id: string; name?: string }): string {
  return m.name?.trim() || m.id;
}

/** "Belt splitter fix (slot agent-mcp)": for one-line texts such as notifications and tool output. */
export function nameWithSlot(x: { id: string; purpose?: string }): string {
  return `${displayName(x)} (slot ${x.id})`;
}

/**
 * w9082: format an arbitrary list of people's names cleanly without "A and B and C" or unbounded single-line overflow:
 * - [] -> ""
 * - ["Ben"] -> "Ben"
 * - ["Ben", "Cara"] -> "Ben and Cara"
 * - ["Ben", "Cara", "Dee"] (max=3) -> "Ben, Cara, and Dee"
 * - ["Ben", "Cara", "Dee", "Eli"] (max=2) -> "Ben, Cara, and 2 others"
 */
export function formatNameList(names: readonly string[], max = 3): string {
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length === 0) return '';
  if (unique.length === 1) return unique[0];
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  if (unique.length <= max) return `${unique.slice(0, -1).join(', ')}, and ${unique.at(-1)}`;
  const rest = unique.length - max;
  return `${unique.slice(0, max).join(', ')}, and ${rest} ${rest === 1 ? 'other' : 'others'}`;
}

/**
 * w9082: deduplicate and label people for pickers/filters by userId so two users sharing a displayName never merge.
 * Appends ` (userId)` only when a displayName collides.
 */
export function disambiguatePeople(people: readonly { userId: string; displayName: string }[]): { userId: string; displayName: string; label: string }[] {
  const byId = new Map<string, { userId: string; displayName: string }>();
  for (const p of people) {
    const key = p.userId.toLowerCase();
    if (!byId.has(key)) byId.set(key, { userId: p.userId, displayName: p.displayName || p.userId });
  }
  const counts = new Map<string, number>();
  for (const p of byId.values()) {
    const k = p.displayName.toLowerCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...byId.values()]
    .map((p) => ({
      ...p,
      label: (counts.get(p.displayName.toLowerCase()) ?? 0) > 1 ? `${p.displayName} (${p.userId})` : p.displayName,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
