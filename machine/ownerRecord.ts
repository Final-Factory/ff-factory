import fs from 'node:fs';
import path from 'node:path';

/**
 * w11567 step 4: whose the agents and light folders are that carry no label of their own (machine/scopeLabel.ts): an agent started
 * by code older than the labels, one whose host folder is gone, and every light folder. Each daemon writes down what is its own while
 * it still has a process to itself; once a project moves into the main daemon nobody could tell any more.
 *
 * `<app folder>/owners.json`. It lies in the daemon's own folder, which no worker can write to, and no file of a running agent is
 * touched. What is not in it is not known, and so is kept. An agent two scopes claim is nobody's: it reads as not known.
 * A light folder goes by its path: two projects' roots each have an agent1.
 */
export class OwnerRecord {
  private readonly file: string;
  private readonly log: (line: string) => void;
  private kept?: { agents: Map<string, AgentOwner>; lights: Map<string, string> };
  private writing: Promise<void> = Promise.resolve();
  private asked = false;

  constructor(file: string, log: (line: string) => void) {
    this.file = file;
    this.log = log;
  }

  private all() {
    if (this.kept) return this.kept;
    const agents = new Map<string, AgentOwner>();
    const lights = new Map<string, string>();
    try {
      // sync-ok: one small file, once per daemon run, before the first message
      const o = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { agents?: Record<string, Partial<AgentOwner>>; lights?: Record<string, unknown> };
      for (const [id, a] of Object.entries(o.agents ?? {})) if (typeof a?.scope === 'string' && Number.isFinite(a.at)) agents.set(id, { scope: a.scope, at: a.at! });
      for (const [p, scope] of Object.entries(o.lights ?? {})) if (typeof scope === 'string') lights.set(p, scope);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`the record of owners could not be read; it is made again from what is here (${(e as Error).message})`);
    }
    return (this.kept = { agents, lights });
  }

  /** `ids` are `scope`'s agents. One another scope claimed before becomes nobody's, for good. */
  agents(ids: Iterable<string>, scope: string, now = Date.now()): void {
    let changed = false;
    for (const id of ids) {
      const was = this.all().agents.get(id.toLowerCase());
      const same = was && (was.scope === scope || was.scope === DISPUTED);
      if (same && now - was.at < AGENT_SEEN_MS) continue;
      if (was && !same) this.log(`agent ${id} is claimed by ${was.scope} and ${scope}: it counts as nobody's`);
      this.all().agents.set(id.toLowerCase(), { scope: same ? was.scope : was ? DISPUTED : scope, at: now });
      changed = true;
    }
    if (changed) this.save();
  }

  /** `paths` are `scope`'s light folders, and all of them: one it named before and does not now is not its any more. */
  lights(paths: Iterable<string>, scope: string): void {
    const now = new Set([...paths].map((p) => path.resolve(p)));
    const { lights } = this.all();
    let changed = false;
    for (const [p, s] of lights) if (s === scope && !now.has(p)) changed = lights.delete(p) || changed;
    for (const p of now) {
      if (lights.get(p) === scope) continue;
      lights.set(p, scope);
      changed = true;
    }
    if (changed) this.save();
  }

  agentOf(id: string): string | undefined {
    return this.all().agents.get(id.toLowerCase())?.scope || undefined;
  }

  /** `scope` just made light folder `dir`: what an earlier folder of that name was is over. */
  madeLight(dir: string, scope: string): void {
    const { lights } = this.all();
    const p = path.resolve(dir);
    if (lights.get(p) === scope) return;
    lights.set(p, scope);
    this.save();
  }

  lightOf(dir: string): string | undefined {
    return this.all().lights.get(path.resolve(dir));
  }

  /** Whose the light folder is that `file` lies in. */
  lightAt(file: string): string | undefined {
    const at = path.resolve(file);
    return [...this.all().lights].find(([p]) => {
      const r = path.relative(p, at);
      return !path.isAbsolute(r) && r !== '..' && !r.startsWith(`..${path.sep}`);
    })?.[1];
  }

  /** The light folders on record as `scope`'s. */
  lightsOf(scope: string): string[] {
    return [...this.all().lights].filter(([, s]) => s === scope).map(([p]) => p);
  }

  /** Forgets agents not seen for AGENT_KEPT_MS that are not `here`. */
  prune(here: ReadonlySet<string>, now = Date.now()): void {
    const { agents } = this.all();
    let changed = false;
    for (const [id, a] of agents) if (!here.has(id) && now - a.at > AGENT_KEPT_MS) changed = agents.delete(id) || changed;
    if (changed) this.save();
  }

  /** Resolves once every change so far is on the disk (or its failure is logged). */
  saved(): Promise<void> {
    return this.writing;
  }

  /** Off the loop, one write at a time; changes made while one waits go with it. */
  private save(): void {
    if (this.asked) return;
    this.asked = true;
    this.writing = this.writing.then(async () => {
      this.asked = false;
      const tmp = `${this.file}.tmp-${process.pid}`;
      const { agents, lights } = this.all();
      try {
        await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, agents: Object.fromEntries(agents), lights: Object.fromEntries(lights) }), { flush: true, mode: 0o600 });
        await fs.promises.rename(tmp, this.file);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
        this.log(`the record of owners could not be written (${(e as Error).message})`);
      }
    });
  }
}

interface AgentOwner {
  scope: string;
  /** When it was last seen here (ms), to AGENT_SEEN_MS. */
  at: number;
}

const DISPUTED = '';

/** How long an agent that is gone from here stays on record. */
export const AGENT_KEPT_MS = 60 * 24 * 60 * 60_000;
const AGENT_SEEN_MS = 24 * 60 * 60_000;
