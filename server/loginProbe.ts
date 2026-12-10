// w8913 (docs/multi-project.md §10): `fffctl user probe`, the per-role check of the live portal. A throwaway member login
// (probe-<hex>) holds the projects given, signs in at the running portal over HTTP with a password made here and never
// shown, and asks what a person with those grants would: its tabs (/api/me), the hub's own pages (/api/intake) and each
// project's pages through the hub (/p/<id>/api/me). Each answer is set against what the grants allow: a granted project
// lets it in (the cell answering, or a cell that is down: the gate let it through), any other project answers 404 as if
// it were not there. The login is deleted at the end by the running portal (server/loginDelete.ts), whatever happened.
//
// One sign-in for every tab (w8913, Ben: "ok i want user's credentials to work once, so if i click a tab i should already
// be signed in in virtue of even seeing the tab"): each granted project's tab must also open signed in, as this login,
// with no second sign-in: its /p/<id>/api/me answers 200 for it. While the cell is still taking the new login in (the
// hub's 503 "project getting ready", CellProxy.notReady) it waits, up to readyMs; a 401 (the page's login form) or a cell
// that does not answer fails it.
//
// It is a member login unless `--owner` (w8939): then it owns the hub (final-factory) so the hub's owner-only pages show
// (the master view's "FF Factory (the portal)" choice), and its device is approved by the command before the sign-in, so
// owner device approval (w7474) neither holds it nor notifies the owners. It is deleted the same way, devices and all. With device approval for members on, the probe's own browser is
// approved by the command itself (it waits like any member's first sign-in), and goes with the login.
import { HUB_PROJECT } from './auth.ts';

export interface ProbeProject {
  id: string;
  archived?: boolean;
  builtIn?: boolean;
}

export interface ProbeCheck {
  what: string;
  want: string;
  got: string;
  ok: boolean;
}

export interface ProbeDeps {
  /** The running portal, e.g. http://127.0.0.1:8787. */
  base: string;
  fetch: typeof fetch;
  /** Device approval for members is on and the sign-in waits: approve the probe login's waiting browser. */
  approveWaiting: () => boolean;
  /** How long a granted tab may say "getting ready" before it counts as not opening (default 45 s). */
  readyMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** w8927: run while still signed in, after the checks and before the sign-out (the browser check, server/liveBrowser.ts). */
  signedIn?: (cookie: string) => Promise<ProbeCheck[]>;
  /**
   * w8939: an owner probe's device cookie (`ffsb_device=<id>`), approved by the command before the sign-in, so an owner
   * probe from the portal's own loopback meets no owner device approval and notifies nobody. Sent with every call.
   */
  device?: string;
}

/** The hub's answer while a cell takes a login in (cellProxy.ts GETTING_READY). */
const GETTING_READY = 'project getting ready';

const PROJECT = /^[a-z0-9][a-z0-9-]{1,31}$/;

/** The project ids `--projects` names ("none", or ids separated by commas), or why they are refused. */
export function parseProbeProjects(spec: string | undefined, known: ProbeProject[]): string[] | string {
  if (!spec) return '--projects: the ids it holds, separated by commas, or none';
  if (spec === 'none') return [];
  const ids = spec.split(',').map((s) => s.trim());
  for (const id of ids) {
    if (!PROJECT.test(id)) return `--projects: not a project id: "${id.slice(0, 40)}"`;
    if (!known.some((p) => p.id === id)) return `--projects: no project "${id}" here (fffctl user list shows the grants; the Projects view the projects)`;
  }
  if (new Set(ids).size !== ids.length) return '--projects: an id is listed twice';
  return ids;
}

/** A name nobody has: probe- and 8 hex digits. */
export function probeName(taken: (name: string) => boolean, hex: () => string): string {
  for (let i = 0; i < 20; i++) {
    const n = `probe-${hex()}`;
    if (!taken(n)) return n;
  }
  throw new Error('no free probe login name');
}

function cookieOf(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

/** Signs `username` in and runs every check; the caller deletes the login after. */
export async function probe(d: ProbeDeps, username: string, password: string, granted: string[], projects: ProbeProject[]): Promise<ProbeCheck[]> {
  const out: ProbeCheck[] = [];
  const call = (p: string, init: RequestInit = {}, cookie = '') =>
    d.fetch(`${d.base}${p}`, { ...init, redirect: 'manual', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(init.headers as Record<string, string> | undefined) } });
  const body = JSON.stringify({ username, password });
  let res = await call('/api/login', { method: 'POST', body }, d.device ?? '');
  if (res.status === 202) {
    const device = cookieOf(res);
    const approved = d.approveWaiting();
    out.push({ what: 'its browser (device approval for members is on)', want: 'approved by this command', got: approved ? 'approved' : 'no waiting browser found', ok: approved });
    if (!approved) return out;
    res = await call('/api/login', { method: 'POST', body }, device);
  }
  const session = cookieOf(res);
  out.push({ what: 'sign in with its password', want: '200 and a session', got: `${res.status}${session ? ' and a session' : ''}`, ok: res.status === 200 && !!session });
  if (res.status !== 200 || !session) return out;
  const cookie = [d.device, session].filter(Boolean).join('; ');

  const active = projects.filter((p) => !p.archived);
  const wantTabs = active.filter((p) => granted.includes(p.id)).map((p) => p.id);
  const me = await call('/api/me', {}, cookie);
  const tabs = me.status === 200 ? ((await me.json()) as { projects?: { id: string }[] }).projects?.map((t) => t.id) ?? [] : [];
  const same = tabs.length === wantTabs.length && wantTabs.every((t) => tabs.includes(t));
  out.push({ what: 'its tabs', want: wantTabs.join(', ') || 'none', got: me.status === 200 ? tabs.join(', ') || 'none' : String(me.status), ok: me.status === 200 && same });

  for (const p of active) {
    const has = granted.includes(p.id);
    if (p.builtIn ?? p.id === HUB_PROJECT) {
      const r = await call('/api/intake', {}, cookie);
      out.push({ what: `${p.id}'s pages (/api/intake)`, want: has ? '200' : '403', got: String(r.status), ok: r.status === (has ? 200 : 403) });
    } else {
      const r = await call(`/p/${p.id}/api/me`, {}, cookie);
      // Let in: the cell answered, or the hub could not reach it (502, 503): the gate let it through either way.
      const letIn = r.status !== 401 && r.status !== 403 && r.status !== 404;
      const note = r.status === 502 || r.status === 503 ? ' (let in; the cell is not answering)' : '';
      out.push({ what: `${p.id}'s pages (/p/${p.id}/api/me)`, want: has ? 'let in' : '404', got: `${r.status}${note}`, ok: has ? letIn : r.status === 404 });
      if (has) out.push(await opensSignedIn(p.id));
    }
  }
  try {
    if (d.signedIn) out.push(...(await d.signedIn(cookie)));
  } catch (e) {
    out.push({ what: 'browser: the run', want: 'done', got: `failed: ${(e as Error).message}`, ok: false });
  } finally {
    await call('/api/logout', { method: 'POST', body: '{}' }, cookie);
  }
  return out;

  /** The tab of `id` opens signed in as this login: /p/<id>/api/me answers 200 for it, waiting out "getting ready". */
  async function opensSignedIn(id: string): Promise<ProbeCheck> {
    const what = `${id}'s tab opens signed in, no second sign-in`;
    const want = `200 as ${username}`;
    const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const until = Date.now() + (d.readyMs ?? 45_000);
    let waited = false;
    for (;;) {
      const r = await call(`/p/${id}/api/me`, {}, cookie);
      const text = await r.text();
      let body: { username?: unknown; error?: unknown } = {};
      try {
        body = JSON.parse(text);
      } catch {
        // not JSON: said below by its status
      }
      if (r.status === 503 && body.error === GETTING_READY && Date.now() < until) {
        waited = true;
        await sleep(1000);
        continue;
      }
      const after = waited ? ' (after "getting ready")' : '';
      if (r.status === 200) return { what, want, got: `200 as ${String(body.username)}${after}`, ok: body.username === username };
      const why = r.status === 401 ? ' (a login form)' : r.status === 503 && body.error === GETTING_READY ? ' (still getting ready)' : r.status >= 502 && r.status <= 504 ? ' (the cell is not answering: not proven)' : '';
      return { what, want, got: `${r.status}${why}${after}`, ok: false };
    }
  }
}

export function describeProbe(username: string, granted: string[], checks: ProbeCheck[], owner?: string): string[] {
  const members = granted.filter((g) => g !== owner);
  const lines = [owner ? `${username}, the owner of ${owner}${members.length ? ` and a member of ${members.join(', ')}` : ''}:` : `${username}, a member of ${granted.join(', ') || 'no project'}:`];
  for (const c of checks) lines.push(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.what}: want ${c.want}, got ${c.got}`);
  const bad = checks.filter((c) => !c.ok).length;
  lines.push(bad ? `${bad} of ${checks.length} checks FAILED` : `all ${checks.length} checks passed`);
  return lines;
}
