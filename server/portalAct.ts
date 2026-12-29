// What a person's own orchestrator does for its person in the portal (w8928, Ben, 2026-12-09: "in general everything this
// webapp can do, like new users or whatever, should be able to be done agentically. very rarely should i have to use the UI
// as a human"). The portal_action tool runs one of the page's own HTTP routes, in this process, signed in as the
// orchestrator's person: the same handler and the same checks as their click (an admin's route checks the admin flag, an
// owner's the owner role), so it reaches exactly what that person's page reaches and nothing more.
//
// Every mutating route in server/index.ts is classified here (portalAct.test.ts reads index.ts and fails on one that is
// not): `act` (a change: the person's own turn, or their words verbatim), `own-turn` (deletes, removes, revokes or ends:
// only in a turn the person started with a message of their own, never on quoted words), or `refused` with why it stays
// the person's click (a secret they type, their browser's own sign-in or device, speaking as them in a chat). GET routes
// are reads: any route the page reads, with no words needed.
import http from 'node:http';
import { Readable } from 'node:stream';

export type ActClass = 'act' | 'own-turn' | 'refused';

export interface PortalActionRule {
  /** HTTP method. */
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** The route's pattern as written in server/index.ts (route(METHOD, pattern)); a const's name is resolved by the test. */
  pattern: string;
  /** What the page calls it, for the tool's catalogue. */
  what: string;
  cls: ActClass;
  /** refused: why it stays the person's click. */
  why?: string;
}

const LOGIN = '([a-zA-Z0-9._-]{2,32})';
const PROJECT = '([a-z0-9][a-z0-9-]{1,31})';
const SPEAK = "an agent speaks as itself (message_agent, message_person, ask_person), never as its person in a chat";

/** Every mutating route of server/index.ts, in its order there. */
export const PORTAL_ACTIONS: readonly PortalActionRule[] = [
  { method: 'POST', pattern: '/api/live/([\\w-]{1,80})/knob', what: 'Live view: set a knob', cls: 'act' },
  { method: 'POST', pattern: '/api/live/([\\w-]{1,80})/reset', what: 'Live view: reset its knobs', cls: 'act' },
  { method: 'POST', pattern: '/api/live/([\\w-]{1,80})/keep', what: 'Live view: keep the knobs', cls: 'act' },
  { method: 'POST', pattern: '/api/for-me/orchestrator', what: "Open (start) the person's own orchestrator", cls: 'act' },
  { method: 'POST', pattern: '/api/master/route', what: 'Master view: route a message to a project', cls: 'refused', why: SPEAK },
  { method: 'POST', pattern: '/api/admin/people', what: 'Settings > Projects & People: add a login (body username, displayName, projects {id: "member"|"owner"}, admin); its one-time set-password link is not answered: it waits for the admin on that page', cls: 'act' },
  { method: 'PUT', pattern: `/api/admin/people/${LOGIN}`, what: "Projects & People: change a login's projects, admin flag or display name (body projects, admin, displayName)", cls: 'act' },
  { method: 'POST', pattern: `/api/admin/people/${LOGIN}/link`, what: "Projects & People: \"Link\", a login's one-time set-password link (24 h; a new one ends the last); not answered: it waits for the admin on that page", cls: 'act' },
  { method: 'POST', pattern: '/api/admin/projects', what: 'Projects & People: add a project (body id, name; url and machine for a portal on another computer)', cls: 'act' },
  { method: 'POST', pattern: `/api/admin/projects/${PROJECT}/import-logins`, what: "Projects & People: bring in a remote project's logins", cls: 'act' },
  { method: 'POST', pattern: `/api/admin/projects/${PROJECT}/update-cell`, what: 'Projects & People: trigger an immediate update of a project cell (optional body sha, immediate)', cls: 'act' },
  { method: 'PUT', pattern: `/api/admin/projects/${PROJECT}`, what: 'Projects & People: rename a project, archive it or bring it back (body name, archived)', cls: 'act' },
  { method: 'PUT', pattern: 'PROJECT_PATH', what: 'Projects & People: assign a machine to a project (path /api/admin/projects/<id>/machines/<machine>; body cap, reserve, profile). The admin; and, while the admin has it on, an owner of that project (GET /api/admin/projects/<id>/machines lists what they may use)', cls: 'act' },
  { method: 'PUT', pattern: '/api/admin/owner-machines', what: "Projects & People: whether project owners may connect computers to their own project (the admin only; body mode \"off\", \"own\" or \"all\"; owners {<computer>: <login> or null}, whose each computer is)", cls: 'own-turn' },
  { method: 'DELETE', pattern: 'PROJECT_PATH', what: 'Projects & People: unassign a machine from a project', cls: 'own-turn' },
  { method: 'POST', pattern: '/api/max/inbound/([\\w-]+)/seen', what: "Max: mark an inbound message seen", cls: 'act' },
  { method: 'POST', pattern: '/api/max/refresh', what: "Max: refresh the token's health", cls: 'act' },
  { method: 'POST', pattern: '/api/intake/poll', what: 'Intake: check for new reports now', cls: 'act' },
  { method: 'POST', pattern: '/api/intake/nightly/toggle', what: 'Intake: the nightly chips (body which enabled|run|review, on)', cls: 'act' },
  { method: 'POST', pattern: '/api/ledger/cleanup', what: 'Ledger: run the cleanup sweep (owners)', cls: 'act' },
  { method: 'POST', pattern: '/api/work/(w[0-9]+)/approve', what: 'Ledger: approve a request waiting for approval', cls: 'act' },
  { method: 'POST', pattern: '/api/work/(w[0-9]+)/priority', what: "Ledger: set a request's priority", cls: 'act' },
  { method: 'POST', pattern: '/api/work/(w[0-9]+)/handups/file', what: "Ledger: file a request's handed-up follow-up", cls: 'act' },
  { method: 'POST', pattern: '/api/work/(w[0-9]+)/card-review/undo', what: "Ledger: take back an orchestrator's answer to a question and ask it again", cls: 'act' },
  { method: 'POST', pattern: '/api/work/(w[0-9]+)/handups/drop', what: "Ledger: drop a request's handed-up follow-up", cls: 'act' },
  { method: 'POST', pattern: '/api/work/(w[0-9]+)/decline', what: 'Ledger: decline a request', cls: 'act' },
  { method: 'POST', pattern: '/api/github/recheck', what: 'GitHub: check the tokens and apps again', cls: 'act' },
  { method: 'POST', pattern: 'DEVICE_DECISION_PATH', what: 'Settings > Devices: approve, deny or revoke a browser (path /api/devices/<id>/approve|deny|revoke)', cls: 'own-turn' },
  { method: 'POST', pattern: '/api/vault', what: 'Vault: add an entry', cls: 'refused', why: 'it carries a secret the person types (a token, a key): a secret never passes through a chat (docs/vault.md)' },
  { method: 'POST', pattern: '/api/vault-agy/start', what: 'Vault: start a Google sign-in to Antigravity CLI (body name, e.g. "agy-ben", owner); answers `page`, the one link your person opens to sign in to Google and paste the code back there', cls: 'act' },
  { method: 'POST', pattern: '/api/vault-agy/([0-9a-f]{12})/code', what: "Vault: Google sign-in's code", cls: 'refused', why: "the code is the person's Google sign-in, a secret: they paste it on the sign-in page the start answers, never in a chat" },
  { method: 'POST', pattern: '/api/vault-agy/cancel', what: 'Vault: cancel a Google sign-in', cls: 'act' },
  { method: 'POST', pattern: '/api/vault-agy/check', what: 'Vault: check a Google sign-in', cls: 'act' },
  { method: 'PUT', pattern: '/api/vault/project-limits', what: "Vault: limit what one project may use of one of the person's own accounts (body account: the entry's name; project: a project id, or \"@main\" for the main portal's own work; percent: 1 to 100 of the account's week, or null for no limit); at the limit that project is held off the account until its weekly reset, others go on; GET the same path for limits, use and resets. The admin only: body person (and GET ?person=) names another login, whose account it then is; that owner is told in their own chat and may change it again", cls: 'act' },
  { method: 'PUT', pattern: '/api/vault/lending', what: "Vault: lend the person's Claude entries and Antigravity sign-ins to a project, or leave it out (body project, on: true, false, or null for the default); any project, on by default. It covers all their entries. The admin only: body person (and GET ?person=) names another login, whose choice it then sets; that owner is told in their own chat and may change it again", cls: 'act' },
  { method: 'POST', pattern: '/api/vault/([a-z0-9._-]{1,40})/rotate', what: "Vault: rotate an entry's secret", cls: 'refused', why: 'it carries the new secret the person types: a secret never passes through a chat' },
  { method: 'PATCH', pattern: '/api/vault/([a-z0-9._-]{1,40})', what: "Vault: change an entry's owner, share, roles, machines or disabled flag (never its secret); its sharing only by its owner or the admin", cls: 'act' },
  { method: 'DELETE', pattern: '/api/vault/([a-z0-9._-]{1,40})', what: 'Vault: remove an entry', cls: 'own-turn' },
  { method: 'POST', pattern: '/api/machines/([a-z0-9-]{1,40})/revoke-credential', what: "Machines: revoke a machine's credential", cls: 'own-turn' },
  { method: 'POST', pattern: '/api/ci-metrics/markers', what: 'CI metrics: add a change marker on the trend (body repo, title, date, prNumber, requestId, note)', cls: 'act' },
  { method: 'POST', pattern: '/api/usage/refresh', what: 'Usage: refresh the meters', cls: 'act' },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/message', what: 'Chat: send a message', cls: 'refused', why: SPEAK },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/react', what: 'Chat: react to a message', cls: 'refused', why: SPEAK },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/answer', what: "Chat: answer an agent's question card", cls: 'refused', why: "the answer is the person's own (their click or their words in that chat), never their orchestrator's pick" },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/compact', what: 'Chat: compact a conversation', cls: 'act' },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/person-messages/read', what: 'Chat: mark person-to-person messages read', cls: 'refused', why: "what the person has read is theirs to say: their own eyes on the message" },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/person-messages/reply', what: 'Chat: reply to a person', cls: 'refused', why: SPEAK },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/seen', what: 'Chat: mark a chat seen', cls: 'refused', why: "what the person has seen is theirs to say: their own eyes on it" },
  { method: 'POST', pattern: '/api/timers/([\\w-]+)/([\\w-]+)', what: "Timers: pause, resume or cancel an orchestrator's timer (body action)", cls: 'act' },
  { method: 'POST', pattern: '/api/attachments', what: 'Attachments: attach a file', cls: 'refused', why: "the file is on the person's own computer, in their browser (agents hand files on with publish_attachment)" },
  { method: 'PUT', pattern: '/api/attachments/uploads/([a-f0-9]{32})', what: 'Attachments: upload a part', cls: 'refused', why: "the file is on the person's own computer, in their browser" },
  { method: 'DELETE', pattern: '/api/attachments/uploads/([a-f0-9]{32})', what: 'Attachments: cancel an upload', cls: 'refused', why: "the upload is the person's browser's" },
  { method: 'POST', pattern: '/api/client/media-trouble', what: "The page's report of a video it could not play", cls: 'refused', why: "the page's own report about the person's browser, no action" },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/title', what: "Chat: rename a session", cls: 'act' },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/interrupt', what: 'Chat: interrupt an agent', cls: 'own-turn' },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/permission', what: "Chat: answer an agent's permission prompt (body requestId, behavior allow|deny)", cls: 'act' },
  { method: 'POST', pattern: '/api/sessions/([\\w-]+)/mode', what: "Chat: an agent's permission mode", cls: 'act' },
  { method: 'POST', pattern: '/api/sessions', what: 'Chat: start a new agent session', cls: 'act' },
  { method: 'DELETE', pattern: '/api/sessions/([\\w-]+)', what: 'Chat: stop and remove an agent session', cls: 'own-turn' },
  { method: 'POST', pattern: '/api/orchestrator/reset', what: 'Reset an orchestrator (a new conversation)', cls: 'refused', why: 'it ends the very conversation the call runs in (compact_conversation is the agent route)' },
  { method: 'POST', pattern: '/api/sandboxes', what: 'Sandboxes: create one', cls: 'act' },
  { method: 'POST', pattern: '/api/standing', what: 'Standing agents: create one', cls: 'act' },
  { method: 'POST', pattern: '/api/standing/([\\w-]+)', what: 'Standing agents: change one', cls: 'act' },
  { method: 'DELETE', pattern: '/api/standing/([\\w-]+)', what: 'Standing agents: delete one', cls: 'own-turn' },
  { method: 'POST', pattern: '/api/standing/([\\w-]+)/(run|stop|pause|resume)', what: 'Standing agents: run now, stop, pause or resume', cls: 'act' },
  { method: 'POST', pattern: '/api/delegations/([\\w-]+)/(approve|reject|bump)', what: "Standing agents: approve, reject or bump a delegation request", cls: 'act' },
  { method: 'POST', pattern: '/api/push/subscribe', what: 'Notifications: subscribe this browser', cls: 'refused', why: "the subscription is the person's browser's own push endpoint" },
  { method: 'POST', pattern: '/api/push/prefs', what: 'Notifications: which notices the person gets', cls: 'act' },
  { method: 'POST', pattern: '/api/push/unsubscribe', what: 'Notifications: unsubscribe this browser', cls: 'refused', why: "the subscription is the person's browser's own" },
  { method: 'POST', pattern: '/api/push/test', what: 'Notifications: send a test notice', cls: 'act' },
  { method: 'POST', pattern: '/api/pool-follow', what: "Settings: make a project follow the main portal's Account pool setting", cls: 'refused', why: "it replaces the project's own setting, which the person chose there: their click (w11685)" },
  { method: 'POST', pattern: '/api/settings', what: "Settings: the person's heartbeat, pool and model", cls: 'act' },
  { method: 'POST', pattern: '/api/dismiss', what: 'Dismiss notices', cls: 'act' },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/switch-branch', what: "Machines: switch a machine's main clone to a branch", cls: 'act' },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/sandboxes/([\\w-]+)/unity', what: "Machines: start or stop a sandbox's Unity editor", cls: 'act' },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/sandboxes/([\\w-]+)/switch-branch', what: "Machines: switch a sandbox's branch", cls: 'act' },
  { method: 'POST', pattern: '/api/machines', what: 'Machines: add a machine (its install command)', cls: 'act' },
  { method: 'POST', pattern: '/api/machines/join', what: 'Machines: a join code for a new machine', cls: 'act' },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/ssh-key/(confirm|reject)', what: "Machines: confirm or reject a computer's changed ssh host key", cls: 'refused', why: "an owner compares the key's fingerprint on that computer and confirms it with their own click (w10946)" },
  { method: 'POST', pattern: '/api/projects/([a-z0-9][a-z0-9-]{1,31})/start', what: "Projects: start a project's stopped portal", cls: 'refused', why: "an owner clicks Start themselves; for them, use ops_worker cell_start in a turn they started (w11544)" },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/redeploy', what: 'Machines: redeploy a machine', cls: 'act' },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/daemon', what: "Machines: start, stop or restart a machine's daemon", cls: 'act' },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/activity-pause', what: "Machines: hold a machine's work while its person uses it, or let it go", cls: 'act' },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/bench/(t\\d{8})/stop', what: 'Machines: stop a bench ticket', cls: 'act' },
  { method: 'POST', pattern: '/api/machines/([\\w-]+)/label', what: "Machines: a machine's label", cls: 'act' },
  { method: 'DELETE', pattern: '/api/machines/([\\w-]+)/left-folders/([\\w-]+)', what: 'Machines: free a light folder that a disconnected project left on a machine (admin; refused while it holds unsaved work)', cls: 'own-turn' },
  { method: 'DELETE', pattern: '/api/machines/([\\w-]+)', what: 'Machines: remove a machine', cls: 'own-turn' },
  { method: 'POST', pattern: '/api/voice/warm', what: 'Voice: warm the speech models', cls: 'act' },
  { method: 'POST', pattern: '/api/voice/install', what: 'Voice: install the speech models', cls: 'act' },
  { method: 'POST', pattern: '/api/voice/transcribe', what: "Voice: transcribe the person's recording", cls: 'refused', why: "the recording is the person's microphone, in their browser" },
  { method: 'POST', pattern: '/api/voice/tts', what: 'Voice: speak a text aloud', cls: 'refused', why: "the sound plays in the person's browser" },
];

/**
 * The page's actions outside the route table (index.ts answers them before it): each stays the person's own, in their
 * browser. Listed for the inventory and the tool's catalogue.
 */
export const OUTSIDE_ROUTES: readonly { what: string; why: string }[] = [
  { what: 'POST /api/login (sign in)', why: "the person's password, in their own browser" },
  { what: 'POST /api/set-password (the one-time link)', why: 'the person chooses their own password; their orchestrator makes the link (POST /api/admin/people/<id>/link)' },
  { what: 'POST /api/logout (sign out)', why: "the person's browser's own session" },
];

export interface ActMatch {
  rule?: PortalActionRule;
  /** A GET: a read. */
  read?: true;
  refused?: string;
}

/**
 * The rule a call matches. `consts` resolves a pattern given as a const name (PROJECT_PATH). A path that matches no
 * mutating rule and is not a GET is refused.
 */
export function matchAction(method: string, pathname: string, consts: Readonly<Record<string, string>> = {}): ActMatch {
  const m = method.toUpperCase();
  if (!pathname.startsWith('/api/')) return { refused: `${pathname}: only the portal's /api/ routes` };
  if (m === 'GET') return { read: true };
  for (const r of PORTAL_ACTIONS) {
    if (r.method !== m) continue;
    const src = consts[r.pattern] ?? r.pattern;
    if (!new RegExp(`^${src}$`).test(pathname)) continue;
    if (r.cls === 'refused') return { rule: r, refused: `${m} ${pathname} (${r.what}) stays the person's click: ${r.why}` };
    return { rule: r };
  }
  const out = OUTSIDE_ROUTES.find((o) => o.what.startsWith(`${m} ${pathname} `));
  if (out) return { refused: `${out.what} stays the person's: ${out.why}` };
  return { refused: `${m} ${pathname}: no such route of the page (portal_action with no method lists them)` };
}

/** The catalogue the tool answers with no method: what it runs, and what stays the person's click and why. */
export function catalogue(): string {
  const act = PORTAL_ACTIONS.filter((r) => r.cls !== 'refused').map((r) => `- ${r.method} ${r.pattern.replace(/\(\[[^)]*\]\{[^)]*\}\)|\(\[[^)]*\][+*]\)|\(w\[0-9\]\+\)|\(t\\\\d\{8\}\)/g, '<id>')}: ${r.what}${r.cls === 'own-turn' ? ' (only in a turn your person started)' : ''}`);
  const refused = [...PORTAL_ACTIONS.filter((r) => r.cls === 'refused').map((r) => `- ${r.what}: ${r.why}`), ...OUTSIDE_ROUTES.map((o) => `- ${o.what}: ${o.why}`)];
  return [
    'portal_action runs one of these as your person, with their rights (the same route their click calls):',
    ...act,
    'Any GET of the page (e.g. /api/admin/people, /api/devices, /api/vault, /api/standing) reads, with no words needed.',
    '',
    "These stay your person's own click, and why:",
    ...refused,
  ].join('\n');
}

/** A request the route table answers as if the person's page sent it: no socket, no cookie, a JSON body. */
export function syntheticRequest(method: string, path: string, body: unknown): http.IncomingMessage {
  const data = body === undefined || method.toUpperCase() === 'GET' ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Readable.from(data) as unknown as http.IncomingMessage;
  Object.assign(req, {
    method: method.toUpperCase(),
    url: path,
    // Never loopback: a route that trusts this machine's own address (pageSockets.fromThisMachine) does not trust this.
    headers: { host: 'portal-action.invalid', 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.1' },
    socket: { remoteAddress: '192.0.2.1' },
    connection: { remoteAddress: '192.0.2.1' },
  });
  return req;
}

/** An answer cut to what a tool result carries. */
export function clipAnswer(v: unknown, max = 8000): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
  return s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} more characters; read a narrower route)` : s;
}
