// w8946 (H4 PR 4): Grace-period forwarding from the portal-only hub (`/`) to the `final-factory` project cell
// (`/p/final-factory/`). Active ONLY when `hub.finalFactoryCell === true`, `hub.forwardLegacyFinalFactory !== false`,
// and `projects.cellOf('final-factory')` exists.
//
// Preserves w8913 isolation: logins without a `final-factory` grant (e.g. Scott, Cassidy) get 404/403 and never reach
// the `final-factory` cell. Shares CellProxy.proxyAs / upgradeAs for all header stripping, HMAC signing, peopleFirst,
// notReady, response sanitization, and sweep() tracking.
import fs from 'node:fs';
import type http from 'node:http';
import type stream from 'node:stream';
import type { AttachmentStore } from './attachments.ts';
import { HUB_PROJECT, type Auth } from './auth.ts';
import type { CellProxy } from './cellProxy.ts';
import { isPortalOnlyHub, type Config } from './config.ts';
import type { Projects } from './projects.ts';
import { tailnetOnly } from './remoteChat.ts';
import type { ReviewStore } from './review.ts';
import type { Store } from './store.ts';

/** Legacy Final-Factory-only authenticated /api/* paths forwarded during the grace period. */
export const LEGACY_FF_API = /^\/api\/(providers\/ffbox|max|intake|review|reports\/r\d+|timed-runs|builds|test-history|ci-metrics)(\/|$)/;

/** A picture, attachment or review file by its old link (w11647). */
const MEDIA = /^\/api\/(?:uploads\/[\w-]+\/[\w-]+|attachments\/att_[a-z0-9]{12}(?:\/download)?|image)$/;

/** The file of a link MEDIA names, looked for only when asked: undefined for a path outside the review folder, which no other portal has. */
export function hubMedia(
  url: URL,
  d: { store: Pick<Store, 'imagePath'>; attachments: Pick<AttachmentStore, 'resolve' | 'pathOf'>; review: Pick<ReviewStore, 'here' | 'contains'> },
): (() => boolean) | undefined {
  const [, , kind, a, b] = url.pathname.split('/');
  if (kind === 'uploads') return () => !!d.store.imagePath(a, b);
  if (kind === 'attachments') {
    return () => {
      try {
        return fs.existsSync(d.attachments.pathOf(d.attachments.resolve([a])[0]));
      } catch {
        return false; // no such record, or one the retention rule removed
      }
    };
  }
  const asked = url.searchParams.get('path');
  const file = asked ? d.review.here(asked) : undefined;
  return file && d.review.contains(file) ? () => fs.existsSync(file) : undefined;
}

const HIT_LOG_INTERVAL_MS = 10 * 60_000;
const UNBOUND_LOG_INTERVAL_MS = 60 * 60_000;

export interface H4ForwardDeps {
  cfg: () => Pick<Config, 'cellMode' | 'hub'>;
  auth: Auth;
  projects: Projects;
  cellProxy: CellProxy;
  send: (res: http.ServerResponse, status: number, body: unknown) => void;
  hasHubLiveView: (sid: string) => boolean;
  hasHubReport: (id: string) => boolean;
  /** hubMedia() of this portal. */
  hubMedia?: (url: URL) => (() => boolean) | undefined;
  ownerUserId: () => string | undefined;
  log?: (line: string) => void;
  now?: () => number;
}

export class H4Forward {
  private readonly d: H4ForwardDeps;
  private readonly lastLog = new Map<string, number>();
  private lastUnboundLog = 0;

  constructor(d: H4ForwardDeps) {
    this.d = d;
  }

  /** Whether old links lead to the project's portal now. */
  active(): boolean {
    const cfg = this.d.cfg();
    return isPortalOnlyHub(cfg) && cfg.hub?.forwardLegacyFinalFactory !== false && !!this.d.projects.cellOf(HUB_PROJECT);
  }

  private noteHit(label: string) {
    const now = (this.d.now ?? Date.now)();
    const prev = this.lastLog.get(label) ?? 0;
    if (now - prev >= HIT_LOG_INTERVAL_MS) {
      this.lastLog.set(label, now);
      (this.d.log ?? console.log)(`w8946: legacy Final Factory route forwarded -> /p/${HUB_PROJECT}${label}`);
    }
  }

  /** WS upgrades at root: `/provider` and non-hub `/live/<sid>` (preserving w8913 isolation). */
  upgrade(req: http.IncomingMessage, socket: stream.Duplex, head: Buffer, url: URL | undefined): boolean {
    if (!url || !this.active()) return false;
    if (url.pathname === '/provider') {
      this.noteHit('/provider');
      return this.d.cellProxy.upgradeAs(req, socket, head, HUB_PROJECT, `/provider${url.search}`, 'provider', { passBearer: 'provider' });
    }
    const live = /^\/live\/([\w-]{1,80})$/.exec(url.pathname);
    if (live && !this.d.hasHubLiveView(live[1])) {
      const origin = req.headers.origin;
      const host = req.headers.host ?? '';
      if (!origin || (origin !== `https://${host}` && origin !== `http://${host}`)) return false;
      const user = this.d.auth.user(req);
      if (!user || !this.d.auth.roleIn(user, HUB_PROJECT)) return false;
      this.noteHit('/live/*');
      return this.d.cellProxy.upgradeAs(req, socket, head, HUB_PROJECT, `${url.pathname}${url.search}`, 'live', {
        user,
        session: this.d.auth.sessionKey(req),
      });
    }
    return false;
  }

  /** HTTP routes at root: scoped intake, `/mcp`, and legacy FF-only `/api/*`. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    if (!this.active()) return false;

    // 1. Scoped intake endpoints (nightly lab, FFBox escalations): forward with Bearer key intact.
    if (req.method === 'POST' && (url.pathname === '/api/intake/nightly' || url.pathname === '/api/intake/ffbox')) {
      this.noteHit(url.pathname);
      return this.d.cellProxy.proxyAs(req, res, HUB_PROJECT, `${url.pathname}${url.search}`, 'machine', { user: '', passBearer: 'intake' });
    }

    // 2. /mcp and /mcp/upload: ?portal=1 stays at hub; FF-granted bound keys forward to FF cell; non-FF logins get 404.
    if ((url.pathname === '/mcp' || url.pathname === '/mcp/upload') && req.method === 'POST') {
      if (url.searchParams.get('portal') === '1') return false;
      const outside = tailnetOnly(req, '/mcp');
      if (outside) {
        this.d.send(res, 403, { error: `refused: ${outside}` });
        return true;
      }
      const who = this.d.auth.bearer(req);
      if (!who.ok) return false; // let hub's own /mcp handler answer 401/429
      if (who.scope) return false; // let hub's own /mcp handler refuse scoped keys
      if (who.user !== undefined) {
        if (this.d.auth.roleIn(who.user, HUB_PROJECT)) {
          this.noteHit(url.pathname);
          return this.d.cellProxy.proxyAs(req, res, HUB_PROJECT, `${url.pathname}${url.search}`, 'mcp', { user: who.user });
        }
        if (this.d.auth.ownsPortal(who.user)) return false; // portal-only owner without FF grant hits hub
        // w8913 isolation (F15): non-FF login never reaches FF cell
        this.d.send(res, 404, { error: 'no such project' });
        return true;
      }
      // Unbound legacy MCP key
      if (this.d.cfg().hub?.forwardUnboundMcp !== false) {
        const owner = this.d.ownerUserId();
        if (owner && this.d.auth.roleIn(owner, HUB_PROJECT)) {
          const now = (this.d.now ?? Date.now)();
          if (now - this.lastUnboundLog >= UNBOUND_LOG_INTERVAL_MS) {
            this.lastUnboundLog = now;
            (this.d.log ?? console.log)(`w8946: unbound MCP key "${who.name}" forwarded to /p/${HUB_PROJECT}/mcp as ${owner}; bind the key to a login and point .mcp.json at /p/${HUB_PROJECT}/mcp`);
          }
          return this.d.cellProxy.proxyAs(req, res, HUB_PROJECT, `${url.pathname}${url.search}`, 'mcp', { user: owner });
        }
      }
      return false;
    }

    // 3. Legacy FF-only authenticated /api/* paths
    if (LEGACY_FF_API.test(url.pathname)) {
      const rep = /^\/api\/reports\/(r\d+)(?:\/|$)/.exec(url.pathname);
      if (rep && this.d.hasHubReport(rep[1])) return false;
      const user = this.d.auth.user(req);
      if (!user) {
        this.d.send(res, 401, { error: 'login required' });
        return true;
      }
      if (!this.d.auth.roleIn(user, HUB_PROJECT)) {
        // w8913 isolation: non-FF login never reaches FF cell
        this.d.send(res, 404, { error: 'no such project' });
        return true;
      }
      this.noteHit(url.pathname.replace(/\/r\d+.*$/, '/r*'));
      return this.d.cellProxy.proxyAs(req, res, HUB_PROJECT, `${url.pathname}${url.search}`, 'api', {
        user,
        extra: req.headers['x-ff-upload'] === '1' ? { 'x-ff-upload': '1' } : {},
      });
    }

    // 4. A file only the cell has any more. A login without Final Factory gets this portal's own answer, as before. One that may not
    // open this portal's files is always sent on, so the answer never tells whether this portal has it. For one that may, a file the
    // cell does not have either gets this portal's own answer: the "removed" words, or 404.
    if (req.method === 'GET' && this.d.hubMedia && MEDIA.test(url.pathname)) {
      const user = this.d.auth.user(req);
      if (!user || !this.d.auth.roleIn(user, HUB_PROJECT)) return false;
      const here = this.d.hubMedia(url);
      const owner = this.d.auth.ownsPortal(user);
      if (!here || (owner && here())) return false;
      this.noteHit(`/api/${url.pathname.split('/')[2]}/*`);
      return this.d.cellProxy.proxyAs(req, res, HUB_PROJECT, `${url.pathname}${url.search}`, 'api', { user, onlyIfFound: owner });
    }

    return false;
  }
}
