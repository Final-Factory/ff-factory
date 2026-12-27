// w8928: portal_action, a person's own orchestrator doing what their page does (server/portalAct.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PORTAL_ACTIONS, catalogue, clipAnswer, matchAction, syntheticRequest } from './portalAct.ts';
import { DEVICE_DECISION_PATH } from './devices.ts';
import { tmpDir } from './testTmp.ts';
import { Auth } from './auth.ts';
import { BEN, CARA, LOTH, setup, WITH_CARA } from './orchestratorsTestKit.ts';

const INDEX = fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf8').replace(/\r/g, '');
const PROJECT_PATH = /^const PROJECT_PATH = '([^']+)';$/m.exec(INDEX)![1];
const CONSTS = { PROJECT_PATH, DEVICE_DECISION_PATH };

/** Every route(...) of index.ts that changes something: [method, pattern as written, or the const's name]. */
function mutatingRoutes(): [string, string][] {
  const out: [string, string][] = [];
  const re = /^route\('(POST|PUT|PATCH|DELETE)', (?:'((?:[^'\\]|\\.)*)'|`([^`]*)`|([A-Z_]+)),/gm;
  for (const m of INDEX.matchAll(re)) out.push([m[1], m[2] !== undefined ? m[2].replace(/\\\\/g, '\\') : m[3] !== undefined ? m[3] : m[4]]);
  return out;
}

/** A rule's pattern as index.ts writes it (a template literal there is the expanded string here). */
const expand = (p: string) => p.replace('${LOGIN}', '([a-zA-Z0-9._-]{2,32})').replace('${PROJECT}', '([a-z0-9][a-z0-9-]{1,31})');

test('w8928: every route of index.ts that changes something is classified in portalAct.ts, and every rule is a route there', () => {
  const routes = mutatingRoutes();
  assert.ok(routes.length >= 80, `read ${routes.length} routes from index.ts`);
  const key = (m: string, p: string) => `${m} ${p}`;
  const inIndex = new Set(routes.map(([m, p]) => key(m, expand(p))));
  const ruled = new Set(PORTAL_ACTIONS.map((r) => key(r.method, r.pattern)));
  const missing = [...inIndex].filter((k) => !ruled.has(k));
  assert.deepEqual(missing, [], 'a new route: classify it in PORTAL_ACTIONS (act, own-turn, or refused with why it stays the person\'s click)');
  const stale = [...ruled].filter((k) => !inIndex.has(k));
  assert.deepEqual(stale, [], 'a rule for a route index.ts no longer has');
  for (const r of PORTAL_ACTIONS) if (r.cls === 'refused') assert.ok(r.why && r.why.length > 20, `${r.method} ${r.pattern}: why it stays the person's click`);
});

test('w8928: matchAction answers the rule, a read, or why it stays the person\'s click', () => {
  assert.equal(matchAction('PUT', '/api/vault/lending', CONSTS).rule?.cls, 'act');
  assert.equal(matchAction('POST', '/api/admin/people/kyled/link', CONSTS).rule?.cls, 'act');
  assert.equal(matchAction('POST', '/api/admin/people', CONSTS).rule?.cls, 'act');
  assert.equal(matchAction('PUT', '/api/admin/projects/wingman/machines/beast', CONSTS).rule?.cls, 'act');
  assert.equal(matchAction('DELETE', '/api/admin/projects/wingman/machines/beast', CONSTS).rule?.cls, 'own-turn');
  assert.equal(matchAction('POST', '/api/devices/dAbCdEfGh/approve', CONSTS).rule?.cls, 'own-turn');
  assert.equal(matchAction('DELETE', '/api/vault/ben-claude-1', CONSTS).rule?.cls, 'own-turn');
  assert.equal(matchAction('GET', '/api/admin/people', CONSTS).read, true);
  assert.match(matchAction('POST', '/api/vault', CONSTS).refused!, /a secret never passes through a chat/);
  assert.match(matchAction('POST', '/api/vault/ben-claude-1/rotate', CONSTS).refused!, /secret/);
  assert.match(matchAction('POST', '/api/sessions/abc/message', CONSTS).refused!, /never as its person/);
  assert.match(matchAction('POST', '/api/login', CONSTS).refused!, /password/);
  assert.match(matchAction('POST', '/api/nothing', CONSTS).refused!, /no such route/);
  assert.match(matchAction('GET', '/machine/x', CONSTS).refused!, /only the portal's \/api\/ routes/);
  const list = catalogue();
  assert.match(list, /PUT \/api\/vault\/lending: Vault: lend/);
  assert.match(list, /stay your person's own click/);
  assert.match(clipAnswer('x'.repeat(9000)), /1000 more characters/);
});

test('w8928: a request portal_action builds reads its JSON body, is never from this machine, and signs in only as its person', async () => {
  const req = syntheticRequest('PUT', '/api/vault/lending', { project: 'wingman', on: true });
  let text = '';
  for await (const c of req as AsyncIterable<Buffer>) text += c.toString();
  assert.deepEqual(JSON.parse(text), { project: 'wingman', on: true });
  assert.equal(req.method, 'PUT');
  assert.notEqual(req.socket.remoteAddress, '127.0.0.1');
  assert.ok(req.headers['x-forwarded-for']);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-portalact-'));
  const auth = new Auth(dir, { trustProxy: false, ownerDeviceApproval: () => 'enforce', onTailnet: () => false });
  await auth.setUser('ben', 'the owners password', { role: 'owner' });
  const plain = syntheticRequest('GET', '/api/me', undefined);
  assert.equal(auth.user(plain), undefined, 'no cookie: nobody');
  auth.actAs(plain, 'ben');
  assert.equal(auth.user(plain), 'ben');
  assert.equal(auth.deviceDecisionRefusal(plain), undefined, "under enforce, the owner's own orchestrator decides as their approved chat");
  const other = syntheticRequest('GET', '/api/me', undefined);
  assert.match(auth.deviceDecisionRefusal(other) ?? '', /approved/);
  const gone = syntheticRequest('GET', '/api/me', undefined);
  auth.actAs(gone, 'nobody');
  assert.equal(auth.user(gone), undefined, 'a login that does not exist');
  fs.rmSync(dir, { recursive: true, force: true });
});

test("w8928: portal_action runs a page route as the person's own orchestrator's person, on their words, and refuses the rest", async (t) => {
  const { o, call, agents } = setup(t, { people: WITH_CARA });
  const ran: [string, string, string, unknown][] = [];
  agents.portalAct = async (user, method, p, body) => {
    ran.push([user, method, p, body]);
    return { status: 200, body: { ok: true } };
  };
  agents.portalActConsts = CONSTS;
  const ben = o.personalFor(BEN);
  const lending = { method: 'PUT', path: '/api/vault/lending', body: { project: 'wingman', on: true } };

  (ben as unknown as { turnStarter?: unknown }).turnStarter = undefined;
  ben.lastFrom = 'human';
  assert.match((await call(ben.info, 'portal_action', {})).text, /PUT \/api\/vault\/lending/);
  const done = await call(ben.info, 'portal_action', lending);
  assert.equal(done.isError, false, done.text);
  assert.match(done.text, /^done: /);
  assert.deepEqual(ran.at(-1), ['ben', 'PUT', '/api/vault/lending', { project: 'wingman', on: true }]);

  // A turn that is not his: a change needs his words; a delete needs a turn he started.
  ben.lastFrom = 'system';
  (ben as unknown as { turnStarter?: unknown }).turnStarter = undefined;
  const n = ran.length;
  assert.match((await call(ben.info, 'portal_action', lending)).text, /done only on Ben's own words/);
  assert.match((await call(ben.info, 'portal_action', { method: 'DELETE', path: '/api/admin/projects/wingman/machines/beast' })).text, /only in a turn Ben started/);
  assert.equal(ran.length, n);
  // A read needs no words.
  assert.equal((await call(ben.info, 'portal_action', { method: 'GET', path: '/api/admin/people' })).isError, false);
  assert.equal(ran.length, n + 1);

  // What stays the person's click is refused before anything runs, in any turn.

  ben.lastFrom = 'human';
  assert.match((await call(ben.info, 'portal_action', { method: 'POST', path: '/api/vault', body: { secret: 'x' } })).text, /stays the person's click: it carries a secret/);
  assert.match((await call(ben.info, 'portal_action', { method: 'POST', path: '/api/sessions/abc/message', body: { text: 'hi' } })).text, /never as its person/);
  assert.equal(ran.length, n + 1);

  // A refusal of the route itself comes back as the page would have got it.
  agents.portalAct = async () => ({ status: 403, body: { error: 'only the admin manages projects and people' } });
  assert.match((await call(ben.info, 'portal_action', { method: 'POST', path: '/api/admin/people/kyled/link' })).text, /^refused \(403\): .*only the admin/s);

  // Each person's orchestrator acts as its own person only.
  agents.portalAct = async (user, method, p, body) => {
    ran.push([user, method, p, body]);
    return { status: 200, body: {} };
  };
  const cara = o.personalFor(CARA);
  (cara as unknown as { turnStarter?: unknown }).turnStarter = undefined;
  cara.lastFrom = 'human';
  await call(cara.info, 'portal_action', lending);
  assert.equal(ran.at(-1)![0], 'cara');
  const loth = o.personalFor(LOTH);
  (loth as unknown as { turnStarter?: unknown }).turnStarter = undefined;
  loth.lastFrom = 'human';
  await call(loth.info, 'portal_action', lending);
  assert.equal(ran.at(-1)![0], 'lothsahn');
});

test('an owner\'s own click only (w10946): their signed-in page decides, portal_action as that owner and everyone else do not', (t) => {
  const dir = tmpDir('ffsb-own-click-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auth = new Auth(dir, { trustProxy: false });
  auth.ownsPortal = (u) => u === 'olive';
  let signedIn: string | undefined = 'olive';
  const real = auth.user.bind(auth);
  auth.user = (req) => real(req) ?? signedIn;
  const page = () => syntheticRequest('POST', '/api/machines/m3/ssh-key/confirm', {});
  assert.equal(auth.ownClickRefusal(page()), undefined);
  signedIn = 'max';
  assert.match(auth.ownClickRefusal(page())!, /only an owner/);
  signedIn = undefined;
  assert.match(auth.ownClickRefusal(page())!, /only an owner/, 'not signed in');
  signedIn = 'olive';
  const acting = page();
  auth.actAs(acting, 'olive');
  assert.match(auth.ownClickRefusal(acting)!, /own click/);
  assert.match(matchAction('POST', '/api/projects/shop/start', CONSTS).refused ?? '', /clicks Start themselves/, 'the Start button is not an orchestrator\'s (w11544)');
  for (const verdict of ['confirm', 'reject']) assert.match(matchAction('POST', `/api/machines/m3/ssh-key/${verdict}`, CONSTS).refused ?? '', /own click/);
});
