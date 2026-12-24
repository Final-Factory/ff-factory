/**
 * w6998: the move rescue, the portal's side (the machine's is machine/moveRescue.ts). Before a move takes a request off a
 * worker, the daemon of the machine it leaves reads every checkout of that worker (its ffu slots, its sandbox or light
 * folder, the clones in its temp folder) and its temp folder's own files; at the "on" stage it also pushes what is not on
 * origin to a rescue branch and publishes the temp folder's files as one attachment. What it found goes into the new
 * worker's handover (HandBack.saved), so the new worker fetches the branch and the attachment instead of stopping for a
 * hand rescue, as w6985's and w6986's new workers did on 2026-11-29 after their requests moved off BEAST.
 *
 * Config `moveRescue` (an owner's setting, set_app_config, read live): { default?: mode, machines?: { <machine id>: mode } },
 * the mode of the machine a request moves OFF (where the rescue runs):
 * - "off": nothing runs (the recovery switch: it needs nobody at any machine).
 * - "warn": the daemon only reads, and the handover and the journal say what the old worker left and where; nothing is
 *   committed, pushed or published.
 * - "on": it commits (beside the checkout, never in it), pushes and publishes; a machine that is offline at the move is
 *   rescued when its daemon says hello again, and the new worker is sent what it saved then.
 * Unset (DEFAULT_MOVE_RESCUE): "on" on lothdesktop, "off" elsewhere (lothsahn, 2026-11-29: "Prototype worker changes in
 * LothDesktop for now"; LothDesktop goes first at every stage, then every other machine on every OS, by the owner's
 * set_app_config moveRescue { default: "on" } once LothDesktop's moves show it works).
 *
 * Nothing here changes how a sandbox, a slot or a temp folder is reset or swept: an old worker's temp folder is already kept
 * while a request it was on is open (w4671, server/resumable.ts workersOf), and a slot taken again saves its holder's work on a
 * rescue/ffu-slot branch first (w5885, machine/ffuSlots.ts rescueWork), which this rescue reports when it runs later.
 */

export type MoveRescueMode = 'off' | 'warn' | 'on';

export interface MoveRescueConfig {
  default?: MoveRescueMode;
  machines?: Record<string, MoveRescueMode>;
}

/** The modes unset config means: LothDesktop first (lothsahn, 2026-11-29). */
export const DEFAULT_MOVE_RESCUE: Required<MoveRescueConfig> = { default: 'off', machines: { lothdesktop: 'on' } };

const isMode = (v: unknown): v is MoveRescueMode => v === 'off' || v === 'warn' || v === 'on';

/**
 * Whether "on" may run (lothsahn's lockout rule: enforce landed in its own PR, merged after an independent review and
 * lothsahn's go). Shut, "on" is refused by set_app_config and read as "warn"; tests shut it to check that.
 */
export const moveRescueGate = { onAllowed: true };

/** The mode of machine `machine` (the one a request moves off) under config `c`; a machine's own entry wins. */
export function moveRescueMode(c: unknown, machine: string | undefined): MoveRescueMode {
  const cfg = c && typeof c === 'object' ? (c as MoveRescueConfig) : {};
  const m = (machine ?? '').toLowerCase();
  const own = cfg.machines && Object.entries(cfg.machines).find(([k]) => k.toLowerCase() === m)?.[1];
  const mode = isMode(own) ? own : isMode(cfg.default) ? cfg.default : (DEFAULT_MOVE_RESCUE.machines[m] ?? DEFAULT_MOVE_RESCUE.default);
  return mode === 'on' && !moveRescueGate.onAllowed ? 'warn' : mode;
}

/** Whether `v` is a valid moveRescue setting (set_app_config); a string is the reason it is not. */
export function moveRescueConfigError(v: unknown): string | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'moveRescue must be an object: { default?: "off"|"warn"|"on", machines?: { <machine id>: "off"|"warn"|"on" } }';
  const c = v as Record<string, unknown>;
  for (const k of Object.keys(c)) if (k !== 'default' && k !== 'machines') return `moveRescue has no key "${k}" (default, machines)`;
  const on = 'moveRescue "on" comes in its own PR, after an independent review and lothsahn\'s go (w6998): "warn" or "off" for now';
  if (!moveRescueGate.onAllowed && (c.default === 'on' || (c.machines && typeof c.machines === 'object' && Object.values(c.machines).includes('on')))) return on;
  if (c.default !== undefined && !isMode(c.default)) return 'moveRescue.default must be "off", "warn" or "on"';
  if (c.machines !== undefined) {
    if (!c.machines || typeof c.machines !== 'object' || Array.isArray(c.machines)) return 'moveRescue.machines must be an object of machine id to "off", "warn" or "on"';
    for (const [k, m] of Object.entries(c.machines)) if (!isMode(m)) return `moveRescue.machines.${k} must be "off", "warn" or "on"`;
  }
  return undefined;
}

/** One checkout the rescue read: what was not on origin, and at "on" where it was kept. */
export interface MoveRescueCheckout {
  /** "ffu slot4", "sandbox slot2", "temp clone ff-factory". */
  label: string;
  branch?: string;
  head?: string;
  /** Uncommitted files (git status lines, untracked included). */
  dirty: number;
  /** HEAD's commits on no branch of origin's (the eighth review, L-2). */
  unpushed: number;
  /** Its other branches and stashes that origin lacks (the eighth review of PR #1673, M-2): "branch side", "stash@{0}". */
  others?: { name: string; sha: string }[];
  /** How many more there were than the rescue takes (machine/moveRescue.ts MAX_OTHER_TIPS). */
  othersLeftOut?: number;
  /** w7160: branches and stashes origin lacks that are an earlier worker's (a game sandbox's, from before this one was placed there). */
  othersEarlier?: number;
  /** w7160: why its other branches and stashes were not read; HEAD's own work is still saved. */
  othersError?: string;
  rescue?: {
    ref: string;
    sha: string;
    pushed: boolean;
    /** Each of `others`, saved on a ref of its own beside `ref` (pushed with it, or in the same bundle). */
    extra?: { ref: string; sha: string; of: string }[];
    bundle?: string;
    /** The ninth review, M-2: HEAD's ref held nothing origin lacks, so the bundle has only `extra`'s refs. */
    headOnOrigin?: boolean;
    /** The eighth review, M-1: with a bundle, the LFS objects its commits need, as a .tar.gz of .git/lfs/objects. */
    lfs?: { files: number; bytes: number; attachment?: string; error?: string };
    error?: string;
    /** w11177: GitHub refuses these commits for good (machine/rescueRefusal.ts permanentRefusal): the same push is never taken. */
    refused?: true;
  };
  error?: string;
}

/** The temp folder's own files (outside its clones and caches): how many, and at "on" the attachment that carries them. */
export interface MoveRescueTemp {
  dir: string;
  files: number;
  bytes: number;
  /** Files left out (too big, past the caps, unreadable). */
  skipped: number;
  /** A few of the newest, relative to the folder. */
  sample: string[];
  /** The walk ran out of its budget (machine/moveRescue.ts WALK_BUDGET): files past it were not looked at. */
  stopped?: boolean;
  attachment?: string;
  error?: string;
}

export interface MoveRescueReport {
  session: string;
  request: string;
  /** It committed, pushed and published ("on"); false: it only read ("warn"). */
  saved: boolean;
  at: string;
  checkouts: MoveRescueCheckout[];
  temp?: MoveRescueTemp;
  /** What the rescue did not read, and why ("sandbox slot1 was not read: worker 1234abcd holds it now"; the w7016 review, H1). */
  notes?: string[];
  /** Branches an earlier slot take saved this session's work on (w5885), with whether they are on origin. */
  /** w11177: `leftOut`, the files GitHub cannot take, and where they are; `refused`, that no later push is tried. */
  slotRescues?: { branch: string; pushed: boolean; slot: string; leftOut?: string; refused?: boolean }[];
}

const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Whether the report found anything the new worker lacks. */
export function rescueFoundWork(r: MoveRescueReport): boolean {
  return r.checkouts.some((c) => c.dirty || c.unpushed || c.others?.length || c.rescue || c.error || c.othersError) || !!r.temp?.files || !!r.slotRescues?.length || !!r.notes?.length;
}

/**
 * The lines the new worker's handover gets (HandBack.saved, server/work.ts handoverNote), in plain words: per checkout what
 * was not pushed and the branch or bundle to fetch it from, then the temp folder's attachment.
 */
export function rescueText(r: MoveRescueReport, machine: string): string {
  const parts: string[] = [];
  for (const c of r.checkouts) {
    // The ninth review of PR #1673, M-1: a checkout the rescue could not read is named, never left out as if it held nothing.
    if (!c.dirty && !c.unpushed && !c.others?.length && !c.rescue && !c.error && !c.othersError && !c.othersEarlier) {
      continue;
    }
    // w7160: what the rescue left of the checkout's other branches, said after its own work.
    const left = `${c.othersError ? `; its other branches and stashes could not be read (${c.othersError}), so look there before you redo work` : ''}${c.othersEarlier ? `; ${c.othersEarlier} branch(es) or stash(es) origin lacks there are from before this worker was placed there, so they were left for their own workers` : ''}`;
    const others = c.others?.length ? `${c.others.length + (c.othersLeftOut ?? 0)} other branch(es) or stash(es) origin lacks (${c.others.map((o) => o.name).join(', ')}${c.othersLeftOut ? `, and ${c.othersLeftOut} more the rescue left behind` : ''})` : '';
    const what = [c.dirty ? `${c.dirty} uncommitted file(s)` : '', c.unpushed ? `${c.unpushed} commit(s) on no branch of origin's` : '', others].filter(Boolean).join(' and ');
    const on = `${machine} ${c.label}${c.branch ? ` (on ${c.branch})` : ''}`;
    const at = parts.length;
    const x = c.rescue?.extra ?? [];
    const extra = x.length ? `; its ${x.map((e) => `${e.of} as ${e.ref}`).join(', ')}` : '';
    const lfs = c.rescue?.lfs;
    const lfsText = !lfs ? '' : lfs.attachment ? `; its ${lfs.files} LFS file(s) (${mb(lfs.bytes)}) are in attachment ${lfs.attachment}, a .tar.gz to unpack into .git/lfs/objects (\`tar -xzf <file> -C .git/lfs/objects\`) before you check it out${lfs.error ? ` (${lfs.error})` : ''}` : `; its ${lfs.files} LFS file(s) were not published (${lfs.error ?? 'no reason given'}): the bundle has only their pointers`;
    if (!what && !c.rescue && c.error) parts.push(`${on} could not be read by the rescue (${c.error}), so it may hold work: look there before you redo it`);
    else if (!what && !c.rescue) {
      // Only `left` to say (w7160).
    } else if (c.rescue?.pushed) parts.push(`${on} had ${what}: saved and pushed as branch ${c.rescue.ref} (${c.rescue.sha.slice(0, 10)})${extra}; \`git fetch origin ${c.rescue.ref}\` and check it out or cherry-pick it${c.rescue.error ? ` (${c.rescue.error})` : ''}`);
    else if (c.rescue?.bundle) parts.push(`${on} had ${what}: its push failed (${c.rescue.error ?? 'no reason given'}), so it is in git bundle ${c.rescue.bundle}${c.rescue.headOnOrigin ? '' : ` as ${c.rescue.ref}`}${extra} (fetch_attachment, then \`git fetch <file> ${c.rescue.headOnOrigin ? (x[0]?.ref ?? c.rescue.ref) : c.rescue.ref}\`)${lfsText}`);
    else if (c.rescue) parts.push(`${on} had ${what}: saved as ${c.rescue.ref} (${c.rescue.sha.slice(0, 10)})${extra} but neither pushed nor published (${c.rescue.error ?? 'not pushed'})${lfsText}`);
    else if (c.error) parts.push(`${on} had ${what}, and the rescue could not save it (${c.error})`);
    else if (what) parts.push(`${on} has ${what}, not saved (the move rescue only reads on ${machine} for now)`);
    if (left) {
      if (parts.length > at) parts[at] += left;
      else parts.push(`${on} had nothing of its own to save${left}`);
    }
  }
  for (const s of r.slotRescues ?? []) parts.push(`an earlier take of ${machine} ffu ${s.slot} saved this worker's work as branch ${s.branch}${s.pushed ? ' (on origin)' : ` (on ${machine} only, ${s.refused ? 'GitHub refused it for good: publish what you need of it' : 'not pushed yet'})`}${s.leftOut ? `; too large for GitHub, on ${machine} only: ${s.leftOut}` : ''}`);
  const t = r.temp;
  if (t?.files) {
    const list = `${t.sample.length ? `: ${t.sample.join(', ')}${t.files > t.sample.length ? ', …' : ''}` : ''}${t.stopped ? ' (the folder is too big to list whole: look in it for more)' : ''}`;
    if (t.attachment) parts.push(`its temp folder's ${t.files} file(s) (${mb(t.bytes)}${t.skipped ? `, ${t.skipped} too big left out` : ''}) are in attachment ${t.attachment}, a .tar.gz (fetch_attachment, then \`tar -xzf\`)${list}`);
    else if (t.error) parts.push(`its temp folder holds ${t.files} file(s) (${mb(t.bytes)}) the rescue could not publish (${t.error})${list}`);
    else parts.push(`its temp folder on ${machine} holds ${t.files} file(s) (${mb(t.bytes)}), not published${list}`);
  }
  for (const n of r.notes ?? []) parts.push(`${machine} ${n}`);
  if (!parts.length) return `the move rescue (w6998) found nothing unpushed in ${r.session}'s checkouts on ${machine}, and no files in its temp folder`;
  const tail = r.saved ? '' : `. FF Factory's move rescue only reads on ${machine} for now (moveRescue "warn"): ask your orchestrator to have that work pushed or published from ${machine} before you redo it`;
  return `the move rescue (w6998) found on ${machine}: ${parts.join('; ')}${tail}`;
}

/** The handover's line when the machine is offline at the move and its rescue waits for it ("on"). */
export function pendingRescueText(machine: string, session: string, branch: string | undefined): string {
  return `${machine} is offline, so the move rescue (w6998) of ${session}'s unpushed work${branch ? ` on ${branch}` : ''} is pending: it runs when ${machine} is back, and you are sent the branch and attachment it saves then. Start from what is pushed; before you redo work it may hold, ask for that message`;
}
