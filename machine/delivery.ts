/**
 * Which transcript lines the portal has written down (w11647: a computer removes its copy of a worker's text only once the portal
 * holds it). A line handed to a socket may be lost with it, so the daemon counts the lines it hands over (`event` and `amend`, in
 * order), asks now and then with `{type:'mark', n}`, and the portal answers `{type:'marked', n}` once all before it are on its disk.
 * The answer names the sessions whose text it could not store (`not`); a computer keeps those sessions' files.
 * Lines not confirmed are kept and go again, first and in order, when the link comes back; the portal ignores a line it has.
 *
 * Numbers are not carried by the lines: they are never dropped (hostWatch.ts trimOutbox) or reordered, so counting them is enough.
 * A portal from before this answers no marks and its welcome says so: a line then counts as delivered once sent, as it did before.
 */
const LINE = ['{"type":"event",', '{"type":"amend",'];

/** Whether a message as sent holds transcript text. */
export const isTranscriptLine = (data: string) => LINE.some((s) => data.startsWith(s));

/** What a hosted session asks of it (agentHost.ts). */
export interface Delivered {
  /** Lines handed over so far: the number of the last one. */
  readonly taken: number;
  /** Every line up to this one is at the portal. */
  readonly confirmed: number;
  /** Line `n` is this session's. Kept here, not by the object that read it: after a daemon start a message makes another object. */
  note(sessionId: string, n: number): void;
  /** This session's last line that is not confirmed. */
  open(sessionId: string): number | undefined;
  /** Text of this session was refused and the link closed since: the portal may never have it. */
  isLost(sessionId: string): boolean;
  /** What was lost is in a file of its own that stays: the session's later text is judged by itself. */
  setAside(sessionId: string): void;
  /** The portal said it could not store all of this session's text: its files stay, whatever is confirmed. */
  refused(sessionId: string): boolean;
  /** Resolves true once line `n` is confirmed and its session is not refused; false after `ms` (no limit without it), or once it is lost. */
  wait(n: number, sessionId: string, ms?: number): Promise<boolean>;
}

export class Delivery implements Delivered {
  taken = 0;
  confirmed = 0;
  /** Sent on this link and not confirmed: lines confirmed+1 onwards. */
  private sent: string[] = [];
  /** undefined until this link's welcome said. */
  private marks: boolean | undefined;
  private waiters: { n: number; sessionId: string; done: (ok: boolean) => void }[] = [];
  /** Sessions the portal's last answer named as not stored: its disk may still take them. */
  private unstored = new Set<string>();
  /** Those a link closed on: the portal may have lost them since, so only the next daemon, which sends them again, can tell. */
  private readonly lost = new Set<string>();
  private readonly last = new Map<string, number>();
  private readonly mark: (n: number) => void;

  /** `mark` sends `{type:'mark', n}` when the link is up. */
  constructor(mark: (n: number) => void) {
    this.mark = mark;
  }

  /** A message was made; it is sent now or waits for the link. */
  made(data: string) {
    if (isTranscriptLine(data)) this.taken++;
  }

  /** A message was handed to the socket. */
  wrote(data: string) {
    if (!isTranscriptLine(data)) return;
    this.sent.push(data);
    if (this.marks === false) this.confirm(this.confirmed + this.sent.length);
  }

  /** The portal's welcome: whether it answers marks. */
  welcomed(marks: boolean) {
    this.marks = marks;
    if (marks) this.ask();
    else this.confirm(this.confirmed + this.sent.length);
  }

  /** Ask how far the portal is, when anything waits for it (each heartbeat, and when something waits). */
  ask() {
    if (this.marks && (this.sent.length || this.unstored.size)) this.mark(this.confirmed + this.sent.length);
  }

  /** The portal's answer. An answer from a link before this one is still true, but never counts more than was sent. */
  confirm(n: number, not: string[] = []) {
    if (this.marks === undefined) return; // from a link that is gone
    this.unstored = new Set(not);
    const more = Math.min(n - this.confirmed, this.sent.length);
    if (more > 0) {
      this.sent.splice(0, more);
      this.confirmed += more;
    }
    for (const [s, l] of this.last) if (l <= this.confirmed) this.last.delete(s);
    this.waiters = this.waiters.filter((w) => w.n > this.confirmed || this.refused(w.sessionId) || (w.done(true), false));
  }

  note(sessionId: string, n: number) {
    if (n > this.confirmed) this.last.set(sessionId, n);
  }

  open(sessionId: string): number | undefined {
    return this.last.get(sessionId);
  }

  isLost(sessionId: string): boolean {
    return this.lost.has(sessionId);
  }

  setAside(sessionId: string) {
    this.lost.delete(sessionId);
  }

  refused(sessionId: string): boolean {
    return this.unstored.has(sessionId) || this.lost.has(sessionId);
  }

  /** The link closed: what it may have lost, in order, to go before everything that waits. */
  linkDown(): string[] {
    this.marks = undefined;
    for (const s of this.unstored) this.lost.add(s);
    this.unstored.clear();
    this.waiters = this.waiters.filter((w) => !this.lost.has(w.sessionId) || (w.done(false), false));
    const out = this.sent;
    this.sent = [];
    return out;
  }

  /** Whether lines were sent that the portal has not confirmed. */
  get waiting(): boolean {
    return this.sent.length > 0;
  }

  wait(n: number, sessionId: string, ms?: number): Promise<boolean> {
    if (n <= this.confirmed && !this.refused(sessionId)) return Promise.resolve(true);
    if (this.lost.has(sessionId)) return Promise.resolve(false);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const w = {
        n,
        sessionId,
        done: (ok: boolean) => {
          clearTimeout(timer);
          resolve(ok);
        },
      };
      this.waiters.push(w);
      if (ms !== undefined)
        timer = setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          resolve(false);
        }, ms);
      this.ask();
    });
  }
}
