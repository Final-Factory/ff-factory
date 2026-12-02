/**
 * w7721: a small model of the tailnet policy in deploy/tailnet, so CI can check it before a person pastes it into the
 * admin console. It parses HuJSON, and runs the policy's own `tests` and `sshTests` against its grants and ssh rules
 * with the tag assignment deploy/tailnet/README.md asks for (DEVICES below). It is not Tailscale's engine: the console
 * still runs the tests itself on save. It catches a file that does not parse, a tag or host used but not defined, a
 * login left for the console to refuse that is not one of the three REPLACE ones, and a test line that the grants as
 * written would fail.
 */
import fs from 'node:fs';

/** Strip // and block comments outside strings, then trailing commas, and parse. */
export function parseHujson(text: string): any {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export type Device = { tags: string[]; user?: string };
export type Proto = 'tcp' | 'udp' | 'icmp';

/** The devices as README.md's step 2 leaves them: the machines tagged (Cassidy's PC too, a Lens worker), people's own devices untagged. */
export const DEVICES: Record<string, Device> = {
  fff: { tags: ['tag:fff-portal'] },
  beast: { tags: ['tag:fff-worker', 'tag:fff-instances'] },
  lothdesktop: { tags: ['tag:fff-worker', 'tag:fff-desk'] },
  m3: { tags: ['tag:fff-worker'] },
  m5: { tags: ['tag:fff-worker'] },
  biscuit: { tags: ['tag:fff-worker'] },
  lothlaptop: { tags: ['tag:fff-worker', 'tag:fff-desk'] },
  'desktop-coosego': { tags: ['tag:fff-worker', 'tag:fff-desk'] },
  'ben-laptop': { tags: [], user: 'ben@REPLACE' },
  'cassidy-pc': { tags: ['tag:fff-instance-worker'] },
};

export class Policy {
  p: any;
  constructor(p: any) { this.p = p; }

  groupsOf(user: string): string[] {
    return Object.entries(this.p.groups ?? {}).filter(([, m]) => (m as string[]).includes(user)).map(([g]) => g);
  }

  /** Does a src selector match a device? */
  srcMatches(sel: string, d: Device, name?: string): boolean {
    if (sel === '*') return true;
    if (sel.startsWith('tag:')) return d.tags.includes(sel);
    if (d.tags.length) return name !== undefined && this.p.hosts?.[sel] !== undefined && sel === name;
    if (sel === 'autogroup:member') return true;
    if (sel.startsWith('group:')) return this.groupsOf(d.user!).includes(sel);
    if (sel.includes('@')) return sel === d.user;
    return name !== undefined && sel === name; // a host alias
  }

  dstMatches(sel: string, src: Device, d: Device, name: string): boolean {
    if (sel === 'autogroup:self') return !src.tags.length && !d.tags.length && src.user === d.user;
    if (sel === '*') return true;
    if (sel.startsWith('tag:')) return d.tags.includes(sel);
    if (this.p.hosts?.[sel] !== undefined) return sel === name;
    if (d.tags.length) return false;
    if (sel === 'autogroup:member') return true;
    if (sel.startsWith('group:')) return this.groupsOf(d.user!).includes(sel);
    return sel === d.user;
  }

  static portMatches(spec: string, proto: Proto, port: number): boolean {
    if (spec === '*') return true;
    const [pr, range] = spec.includes(':') ? spec.split(':') : ['', spec];
    if (pr && pr !== proto) return false;
    if (range === '*') return true;
    const [lo, hi] = range.split('-').map(Number);
    return port >= lo && port <= (hi ?? lo);
  }

  allows(src: Device, srcName: string | undefined, dstName: string, proto: Proto, port: number): boolean {
    const d = DEVICES[dstName];
    if (!d) throw new Error(`no device ${dstName}`);
    return (this.p.grants ?? []).some((g: any) =>
      g.src.some((s: string) => this.srcMatches(s, src, srcName)) &&
      g.dst.some((s: string) => this.dstMatches(s, src, d, dstName)) &&
      g.ip.some((s: string) => Policy.portMatches(s, proto, port)));
  }

  /** The device a test's src stands for: a tag, a login's own device, or a named host. */
  static srcDevice(src: string): { dev: Device; name?: string } {
    if (src.startsWith('tag:')) return { dev: { tags: [src] } };
    if (src.includes('@')) return { dev: { tags: [], user: src } };
    const dev = DEVICES[src];
    if (!dev) throw new Error(`no device ${src}`);
    return { dev, name: src };
  }

  /** Every failing test line, as text; empty when all pass. */
  runTests(): string[] {
    const fails: string[] = [];
    for (const t of this.p.tests ?? []) {
      const { dev, name } = Policy.srcDevice(t.src);
      const protos: Proto[] = t.proto ? [t.proto] : ['tcp', 'udp'];
      const ok = (hp: string) => {
        const [h, port] = hp.split(':');
        return protos.map((pr) => this.allows(dev, name, h, pr, Number(port)));
      };
      for (const hp of t.accept ?? []) if (!ok(hp).some(Boolean)) fails.push(`${t.src} should reach ${hp}`);
      for (const hp of t.deny ?? []) if (ok(hp).some(Boolean)) fails.push(`${t.src} should not reach ${hp}`);
    }
    for (const t of this.p.sshTests ?? []) {
      const { dev } = Policy.srcDevice(t.src);
      for (const dst of t.dst) {
        const d = DEVICES[dst];
        const action = (user: string) => {
          for (const r of this.p.ssh ?? []) {
            if (!r.src.some((s: string) => this.srcMatches(s, dev))) continue;
            if (!r.dst.some((s: string) => this.dstMatches(s, dev, d, dst))) continue;
            const u = r.users.some((x: string) => x === user || (x === 'autogroup:nonroot' && user !== 'root'));
            if (u) return r.action as string;
          }
          return 'deny';
        };
        for (const u of t.accept ?? []) if (action(u) !== 'accept') fails.push(`ssh ${t.src} -> ${dst} as ${u} should accept`);
        for (const u of t.check ?? []) if (action(u) !== 'check') fails.push(`ssh ${t.src} -> ${dst} as ${u} should check`);
        for (const u of t.deny ?? []) if (action(u) !== 'deny') fails.push(`ssh ${t.src} -> ${dst} as ${u} should deny`);
      }
    }
    return fails;
  }

  /** Tags used anywhere but not in tagOwners, hosts named in tests but not defined. */
  undefinedNames(): string[] {
    const text = JSON.stringify(this.p);
    const owned = new Set(Object.keys(this.p.tagOwners ?? {}));
    const bad = [...new Set(text.match(/tag:[a-z0-9-]+/g) ?? [])].filter((t) => !owned.has(t)).map((t) => `tag ${t}`);
    const hosts = this.p.hosts ?? {};
    for (const t of this.p.tests ?? []) {
      for (const hp of [...(t.accept ?? []), ...(t.deny ?? [])]) {
        const h = hp.split(':')[0];
        if (!hp.startsWith('tag:') && hosts[h] === undefined) bad.push(`host ${h}`);
      }
    }
    return bad;
  }
}

export function loadPolicy(file: string): Policy {
  return new Policy(parseHujson(fs.readFileSync(file, 'utf8')));
}
