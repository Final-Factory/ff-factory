/**
 * w11567 step 4: what a project's daemon saw at its door (machine/door.ts), kept in `<appDir>/door.json`, so that the project moves
 * into the shared daemon only after normal work in which every agent, folder and file asked about was known to be its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DoorRefusal } from './door.ts';
import type { ToDaemon } from '../server/machineProtocol.ts';

/** The work that has to have gone through the door: a message to an agent, a stop, and a clean-up. */
const NEEDED = ['send', 'stop', 'clean-up'] as const;
type Needed = (typeof NEEDED)[number];

export function neededBy(msg: ToDaemon): Needed | undefined {
  if (msg.type === 'send' || msg.type === 'stop') return msg.type;
  return msg.type === 'remove' || (msg.type === 'sandbox' && msg.op === 'delete') ? 'clean-up' : undefined;
}

export interface DoorSeen {
  version: 1;
  scope: string;
  /** When the watch began: the daemon start after the last one with something in `unclear`. */
  since: string;
  /** When each kind of work first went through as this project's own. */
  done: Partial<Record<Needed, string>>;
  /** What would be refused after the move although this project asked for it, by kind of message, with the first reason. */
  unclear: Record<string, string>;
}

/** Why the project of record `seen` may not move into the shared daemon yet; undefined when it may. */
export function notReady(seen: DoorSeen | undefined, scope: string): string | undefined {
  if (!seen || seen.scope !== scope) return `nothing says what project ${scope}'s door saw`;
  const unclear = Object.entries(seen.unclear);
  if (unclear.length) return `${unclear.length} kind(s) of its own work would be refused: ${unclear.map(([type, why]) => `${type}: ${why}`).join('; ').slice(0, 600)}`;
  const missing = NEEDED.filter((n) => !seen.done[n]);
  return missing.length ? `since ${seen.since} no ${missing.join(', no ')} of its own went through the door` : undefined;
}

export const doorRecordFile = (appDir: string): string => path.join(appDir, 'door.json');

/** The record of the daemon whose app folder is `appDir`; undefined when there is none that can be read. */
export function readDoorRecord(appDir: string): DoorSeen | undefined {
  try {
    // sync-ok: one small file, once per daemon start and once at a move
    const o = JSON.parse(fs.readFileSync(doorRecordFile(appDir), 'utf8')) as Partial<DoorSeen>;
    const plain = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
    return o.version === 1 && typeof o.scope === 'string' && typeof o.since === 'string' && plain(o.done) && plain(o.unclear) ? (o as DoorSeen) : undefined;
  } catch {
    return undefined;
  }
}

export class DoorRecord {
  readonly seen: DoorSeen;
  private readonly appDir: string;
  private readonly log: (line: string) => void;
  private writing: Promise<void> = Promise.resolve();

  /** Goes on with a clean record from before this start; one with something unclear in it begins again. */
  constructor(appDir: string, scope: string, log: (line: string) => void, now = new Date()) {
    this.appDir = appDir;
    this.log = log;
    const was = readDoorRecord(appDir);
    const clean = was?.scope === scope && !Object.keys(was.unclear).length;
    this.seen = clean ? was : { version: 1, scope, since: now.toISOString(), done: {}, unclear: {} };
    if (!clean) this.save();
  }

  /** Whether `msg` going through would add something, to spare the look at whose it is. */
  wants(msg: ToDaemon): boolean {
    const n = neededBy(msg);
    return !!n && !this.seen.done[n];
  }

  /** `msg` went through, and it is about something of this project's own. */
  own(msg: ToDaemon, now = new Date()): void {
    const n = neededBy(msg);
    if (!n || this.seen.done[n]) return;
    this.seen.done[n] = now.toISOString();
    this.changed();
  }

  refused(msg: ToDaemon, no: DoorRefusal): void {
    // What acts on the computer is the main portal's after the move, on purpose.
    if (no.class === 'computer' || no.class === 'game' || Object.hasOwn(this.seen.unclear, msg.type)) return;
    if (Object.keys(this.seen.unclear).length >= 50) return;
    this.seen.unclear[msg.type] = no.why.slice(0, 300);
    this.changed();
  }

  saved(): Promise<void> {
    return this.writing;
  }

  private changed(): void {
    this.save();
    this.log(notReady(this.seen, this.seen.scope) ?? `project ${this.seen.scope}'s own work since ${this.seen.since} all went through the door: it may move into the shared daemon`);
  }

  private save(): void {
    const text = JSON.stringify(this.seen);
    this.writing = this.writing.then(async () => {
      const file = doorRecordFile(this.appDir);
      const tmp = `${file}.tmp-${process.pid}`;
      try {
        await fs.promises.writeFile(tmp, text, { flush: true, mode: 0o600 });
        await fs.promises.rename(tmp, file);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
        this.log(`the record of the door could not be written (${(e as Error).message})`);
      }
    });
  }
}
