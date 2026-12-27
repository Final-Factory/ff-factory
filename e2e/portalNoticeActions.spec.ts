import type { WebSocketRoute } from '@playwright/test';
import { appState, expect, expectNoHorizontalOverflow, isMobile, sendMessage, signIn, test, uniqDigits } from './fixtures.ts';
import type { DelegationRequest, ServerEvent, SessionInfo, WorkItem } from '../shared/types.ts';

/**
 * w9956 (ben, following w9012): since w9008 the portal owners' All projects chat is the portal orchestrator's own chat
 * (OrchestratorView, Transcript's NoticeRow), and its notices offered nothing. They now do as the All projects chat without
 * the portal grant (MasterView, w8979, w9012): Answer brings the card into view in Waiting on you, a worker's permission is
 * allowed or denied from its row, a delegation approved, and an answered one says how and by whom.
 */
test.describe('w9956 notices in the portal owners’ All projects chat', () => {
  test.use({ serviceWorkers: 'block' });

  test('Answer to the card, Allow and Deny on a permission, Approve on a delegation, and how each was answered', async ({ page }) => {
    const tag = uniqDigits();
    const t0 = Date.now() - 60 * 60_000;
    const at = (min: number) => new Date(t0 + min * 60_000).toISOString();
    const W1 = `perm-a-${tag}`;
    const W2 = `perm-b-${tag}`;
    const W3 = `perm-c-${tag}`;
    const DL = `dl-${tag}`;
    const NEEDS_YOU =
      `[needs you] w9${tag.slice(-3)}1 "Google sign-in for the agy accounts ${tag}"\nWhat it is: The agy accounts sign in with Google.\n\n` +
      'Question (its worker 6d1c0a52 stopped and waits on Ben):\n\nSign in at accounts.google.com with the agy account, then say "done".';
    const PERMISSION = (sid: string, title: string) =>
      `[worker update] agent "${title}" (session ${sid}) (requested by tester) in sandbox beast/agent4 is waiting for permission to use Bash with ` +
      '{"command":"git push origin HEAD:beta","description":"Push the fix to the beta branch"}. You cannot approve it; tell the user it needs them (the approval card is in that sandbox\'s panel).';
    const DELEGATION = `[standing agent] "PR reviewer" asks for work (delegation request ${DL}): "Fix the flaky login test". It waits for tester's approval.`;
    const NEEDS_ID = `w9${tag.slice(-3)}1`;

    await signIn(page);
    await page.goto('/#/portal');
    await expect(page.locator('.orch .composer-input').first()).toBeVisible();
    const full = await appState(page.request);
    const portal = full.portalOrchestratorId!;
    expect(portal, 'the owner has a portal orchestrator').toBeTruthy();
    // A transcript with a line in it: an empty one is drawn as the empty page and not read.
    const said = `w9956 ${tag}`;
    await sendMessage(page.request, portal, said);
    await expect.poll(async () => JSON.stringify(await (await page.request.get(`/api/sessions/${portal}/events?limit=50`)).json()), { timeout: 15_000 }).toContain(`Echo: ${said}`);

    // The portal orchestrator's transcript with the notices at its end, far above any live seq (w9081).
    const NOTICES: [number, string][] = [
      [0, NEEDS_YOU],
      [2, PERMISSION(W1, `Skip a removed station ${tag}`)],
      [3, PERMISSION(W2, `Fix the belt ${tag}`)],
      [4, PERMISSION(W3, `Tidy the docs ${tag}`)],
      [5, DELEGATION],
    ];
    await page.route(new RegExp(`/api/sessions/${portal}/events\\?limit=`), async (route) => {
      const res = await route.fetch();
      const evs = (await res.json()) as { seq: number }[];
      const last = (evs.at(-1)?.seq ?? 0) + 100_000;
      NOTICES.forEach(([min, text], i) => evs.push({ seq: last + i, t: at(min), kind: 'user', from: 'system', text } as never));
      return route.fulfill({ response: res, json: evs });
    });

    // What waits on the owner, as the server's events would bring it after each state (the state itself comes as a delta
    // on the page's own copy): two workers' prompts, a delegation (until approved) and the question.
    let approved = false;
    let ws: WebSocketRoute | undefined;
    const ME = { userId: 'tester', displayName: 'tester' };
    const orch = full.sessions.find((x) => x.id === portal)!;
    const worker = (id: string, title: string, min: number, requestId: string) =>
      ({ ...orch, id, kind: 'worker', portal: undefined, orchestratorRole: undefined, title, status: 'waiting', requestedBy: ME, pendingPermissions: [{ requestId, toolName: 'Bash', input: { command: 'git push origin HEAD:beta' }, createdAt: at(min) }] }) as unknown as SessionInfo;
    const delegation = () => ({ id: DL, agentId: `sa-${tag}`, agentName: 'PR reviewer', title: 'Fix the flaky login test', task: 'Fix it.', createdAt: at(5), status: approved ? 'approved' : 'pending', log: [] }) as unknown as DelegationRequest;
    const asked = { id: NEEDS_ID, title: `Google sign-in for the agy accounts ${tag}`, brief: 'Sign in.', priority: 'normal', keys: [], requestedBy: ME, requesters: [ME], humanAsked: false, status: 'question', createdAt: at(0), updatedAt: at(0), sessionIds: [], overlaps: [], asks: 0, log: [], ledger: 'portal', question: { text: 'Have you signed in to the agy account?', at: at(0) } } as unknown as WorkItem;
    const waits = (): ServerEvent[] => [
      { type: 'session', session: worker(W1, `Skip a removed station ${tag}`, 2, `rq1-${tag}`) },
      { type: 'session', session: worker(W2, `Fix the belt ${tag}`, 3, `rq2-${tag}`) },
      { type: 'delegation', request: delegation() },
      { type: 'work', item: asked },
    ];
    await page.routeWebSocket(/\/ws(\?|$)/, (route) => {
      ws = route;
      const server = route.connectToServer();
      server.onMessage((raw) => {
        route.send(raw);
        if ((JSON.parse(String(raw)) as ServerEvent).type === 'state') for (const e of waits()) route.send(JSON.stringify(e));
      });
      route.onMessage((m) => server.send(m));
    });
    // The owner's lately answered prompts and decided delegations (GET /api/for-me?ledger=portal): W3's was denied by Sam.
    const forMe: string[] = [];
    await page.route(/\/api\/for-me\?/, (route) => {
      forMe.push(route.request().url());
      return route.fulfill({
        json: { project: 'portal', orchestrator: { id: portal, status: 'idle' }, chat: [], cards: [], recent: [], answered: [{ sessionId: W3, requestId: `rq3-${tag}`, at: at(4), allow: false, by: 'Sam' }], ...(approved ? { decided: [{ delegationId: DL, approved: true }] } : {}) },
      });
    });
    const decided: { url: string; body: { requestId: string; allow: boolean } }[] = [];
    await page.route(/\/api\/sessions\/perm-[^/]+\/permission$/, async (route) => {
      decided.push({ url: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
      await route.fulfill({ json: { ok: true } });
    });
    const approvals: string[] = [];
    await page.route(/\/api\/delegations\/[^/]+\/approve$/, async (route) => {
      approvals.push(new URL(route.request().url()).pathname);
      approved = true;
      await route.fulfill({ json: { id: DL, status: 'approved' } });
      // The server's next event: the delegation no longer waits.
      ws?.send(JSON.stringify({ type: 'delegation', request: delegation() } satisfies ServerEvent));
    });

    await page.reload();
    const chat = page.locator('.orch .transcript');
    const row = (text: string) => chat.locator('.notice', { hasText: text }).last();
    await expect(row(`Skip a removed station ${tag}`)).toBeVisible();
    await expect.poll(() => forMe.some((u) => u.includes('ledger=portal'))).toBe(true);

    // A permission: Allow and Deny on the row, each sent to the worker's own session route with its request id.
    const p1 = row(`Skip a removed station ${tag}`).locator('.master-notice-act');
    await expect(p1.getByRole('button')).toHaveText(['Allow', 'Deny']);
    await p1.getByRole('button', { name: 'Allow' }).click();
    await expect.poll(() => decided.length).toBe(1);
    expect(decided[0].url).toMatch(new RegExp(`/api/sessions/${W1}/permission$`));
    expect(decided[0].body).toMatchObject({ requestId: `rq1-${tag}`, allow: true });
    await expect(page.getByText('Allowed.', { exact: true }).first()).toBeVisible();
    await row(`Fix the belt ${tag}`).locator('.master-notice-act').getByRole('button', { name: 'Deny' }).click();
    await expect.poll(() => decided.length).toBe(2);
    expect(decided[1].url).toMatch(new RegExp(`/api/sessions/${W2}/permission$`));
    expect(decided[1].body).toMatchObject({ requestId: `rq2-${tag}`, allow: false });

    // A permission answered elsewhere says how, and by whom, with nothing offered.
    const denied = row(`Tidy the docs ${tag}`).locator('.master-notice-done');
    await expect(denied).toHaveText('Denied by Sam');
    await expect(denied).toHaveAttribute('data-answer', 'deny');
    await expect(row(`Tidy the docs ${tag}`).locator('.master-notice-act')).toHaveCount(0);

    // A delegation is approved from its row, and then says it was approved.
    const deleg = row('PR reviewer').locator('.master-notice-act');
    await expect(deleg.getByRole('button')).toHaveText(['Approve', 'Answer']);
    await deleg.getByRole('button', { name: 'Approve' }).click();
    await expect.poll(() => approvals).toEqual([`/api/delegations/${DL}/approve`]);
    await expect(page.getByText('Approved.', { exact: true }).first()).toBeVisible();
    await expect(row('PR reviewer').locator('.master-notice-done')).toHaveText('Approved');
    await expect(row('PR reviewer').locator('.master-notice-act')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // The question: Answer brings its card into view in Waiting on you (the right panel on a wide window, its page on a phone).
    const q = row(`Google sign-in for the agy accounts ${tag}`);
    const go = q.locator('.master-notice-act').getByRole('button', { name: 'Answer' });
    await expect(go.locator('svg')).toHaveCount(0);
    await go.click();
    const card = page.locator(`[data-key^="w:${NEEDS_ID}"]`).first();
    await expect(card).toBeInViewport();
    // Marked, so a press for a card already open and in view still shows where it is (a critic).
    await expect(card.locator('> *').first()).toHaveClass(/\bflash\b/);
    if (isMobile(page)) await expectNoHorizontalOverflow(page);
  });
});
