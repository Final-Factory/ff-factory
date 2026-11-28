import type { Page } from "@playwright/test";
import { expect, isMobile, signIn, test } from "./fixtures.ts";
import type {
  AppState,
  DelegationRequest,
  ServerEvent,
  SessionInfo,
  WorkItem,
} from "../shared/types.ts";

/**
 * The Waiting on you list (w6825, layout B of r228, Ben: "the intake more front and center in the experience instead of me
 * having to click dispatcher -> waiting on input"): the orchestrator page's right panel from 1280 px, its own page below.
 * Its cards are the Waiting on input tab's: a click there sends exactly what the same click on the tab sends, as the
 * person's own message. Every count of what waits on you reads one list: the panel, the tab, the sidebar, the bell and
 * the browser title agree.
 */

const at = () => new Date(Date.now() - 2 * 3_600_000).toISOString();

/** A permission prompt, an agent's request for a worker and a question with two answers, all on the signed-in tester. */
function onTester(s: AppState): AppState {
  const me = { userId: s.me!.userId, displayName: s.me!.displayName };
  const t = at();
  const asks = [
    {
      question: "Ship the splitter fix to develop now?",
      options: [
        { label: "Ship it", description: "It merges on green." },
        { label: "Hold it", description: "Nothing happens until you say." },
      ],
    },
  ];
  const w = {
    id: "w9901",
    title: "Belt splitter drops items",
    brief: "Players lose items at three-way junctions.",
    priority: "normal",
    keys: [],
    requestedBy: me,
    requesters: [me],
    humanAsked: true,
    status: "active",
    createdAt: t,
    updatedAt: t,
    sessionIds: ["wk9901aa"],
    overlaps: [],
    asks: 0,
    log: [],
    needsYou: {
      key: `declared:wk9901aa:${t}`,
      kind: "declared",
      question: "Ship the splitter fix to develop now?",
      who: [me.displayName],
      to: [me.userId],
      at: t,
      previews: [],
      prs: [],
      worker: "wk9901aa",
      asks,
    },
  } as unknown as WorkItem;
  const worker = {
    id: "wk9901aa",
    kind: "worker",
    title: "w9901: worker",
    status: "idle",
    createdAt: t,
    lastActivityAt: t,
    requestedBy: me,
    pendingPermissions: [],
    waitingOn: { who: me.displayName, what: "Ship the splitter fix to develop now?", at: t, asks },
  } as unknown as SessionInfo;
  const prompter = {
    id: "wkperm01",
    kind: "worker",
    title: "Honest co-op client",
    status: "waiting_permission",
    createdAt: t,
    lastActivityAt: t,
    requestedBy: me,
    pendingPermissions: [{ requestId: "rq-w6825", toolName: "Bash", input: { command: "git push origin HEAD:develop" }, createdAt: t }],
  } as unknown as SessionInfo;
  const deleg: DelegationRequest = {
    id: "dl-w6825",
    agentId: "ag-triage",
    agentName: "Discord triage",
    title: "Fix the splitter round-robin",
    task: "The index wraps at 2: fix it with a test.",
    createdAt: t,
    status: "pending",
  };
  // Only these three wait on the tester: what other tests left on the shared server (prompts, agents' requests, questions)
  // is taken out, so the counts are this test's.
  const quiet = s.sessions.map((x) => ({ ...x, pendingPermissions: [], openAsks: [], waitingOn: undefined }) as SessionInfo);
  return { ...s, work: [w], sessions: [...quiet, worker, prompter], delegations: [deleg] };
}

interface Sent {
  path: string;
  body: unknown;
}

/** Serve the tester's three waits, and catch every answer a click sends before it reaches the server. */
async function rig(page: Page): Promise<Sent[]> {
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((raw) => {
      const e = JSON.parse(String(raw)) as ServerEvent;
      if (e.type === "state") return ws.send(JSON.stringify({ type: "state", state: onTester(e.state) } satisfies ServerEvent));
      // The rigged state stays as it is: nothing the server says about sessions, the ledger or delegations replaces it.
      if (e.type === "session" || e.type === "session_removed" || e.type === "work" || e.type === "delegation") return;
      ws.send(raw);
    });
    ws.onMessage((m) => server.send(m));
  });
  // A busy machine's page fetches /api/state before its socket opens; the socket then sends only what changed since, so
  // the fetched copy is rigged too, or the server's own waits stay on the page.
  await page.route(/\/api\/state(\?|$)/, async (route) => {
    const res = await route.fetch();
    if (!res.ok()) return route.fulfill({ response: res });
    await route.fulfill({ response: res, json: onTester((await res.json()) as AppState) });
  });
  const sent: Sent[] = [];
  const keep = (body: string) => async (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    sent.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    await route.fulfill({ status: 200, contentType: "application/json", body });
  };
  await page.route("**/api/sessions/*/message", keep('{"ok":true,"queued":false}'));
  await page.route("**/api/sessions/*/permission", keep('{"ok":true}'));
  await page.route("**/api/delegations/*/*", keep('{"id":"dl-w6825","status":"approved","workId":"w9902"}'));
  return sent;
}

/** What the click sent, without the per-click id that de-duplicates a resend. */
const plain = (s: Sent[]) => s.map((x) => ({ path: x.path, body: { ...(x.body as object), clientId: undefined } }));

test.describe("w6825: Waiting on you", () => {
  test("a click in the panel sends exactly what the same click on the Waiting on input tab sends", async ({ page, browser }) => {
    test.skip(isMobile(page), "the panel is the wide window's; the phone's list page has the same cards");
    await page.setViewportSize({ width: 1600, height: 1000 });
    const sent = await rig(page);
    await signIn(page);

    // On the tab: allow the prompt, approve the agent's request, answer the question.
    await page.goto("/#/dispatcher/waiting");
    const tab = page.getByTestId("waiting-mine");
    await tab.getByRole("button", { name: "Allow" }).click();
    await tab.getByTestId("wp-deleg-dl-w6825").getByRole("button", { name: "Approve: queue it" }).click();
    await tab.getByTestId("wait-w9901").getByTestId("qc-option").first().click();
    await expect.poll(() => sent.length).toBe(3);
    const onTab = plain(sent.splice(0));

    // In the panel, the same three clicks, from a fresh browser that has seen none of them (a page keeps what it sent).
    const ctx = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width: 1600, height: 1000 }, colorScheme: "dark" });
    const fresh = await ctx.newPage();
    const sent2 = await rig(fresh);
    await signIn(fresh);
    await fresh.goto("/#/");
    const panel = fresh.getByTestId("waiting-panel");
    await expect(panel.getByTestId("waiting-panel-count")).toHaveText("3");
    await panel.getByTestId("wp-prompts").getByRole("button", { name: "Allow" }).click();
    // The agent's request is the open card; the question a folded row, with no answer buttons on it.
    const row = panel.getByTestId("wp-row-w:w9901");
    await expect(row).toBeVisible();
    await expect(row.getByRole("button")).toHaveCount(0);
    await panel.getByTestId("wp-open-d:dl-w6825").getByRole("button", { name: "Approve: queue it" }).click();
    // Answered: a one-line receipt, and the next card opens.
    await expect(panel.getByTestId("wp-receipt-d:dl-w6825")).toContainText("You answered: Approve: queue it");
    const open = panel.getByTestId("wp-open-w:w9901");
    await expect(open).toBeVisible();
    await open.getByTestId("qc-option").first().click();
    await expect(panel.getByTestId("wp-receipt-w:w9901")).toContainText("You answered: Ship it");
    await expect.poll(() => sent2.length).toBe(3);
    expect(plain(sent2)).toEqual(onTab);
    await ctx.close();
    // The answer goes as the person's own message to their orchestrator, the question quoted.
    const msg = sent2.find((x) => x.path.endsWith("/message"))!.body as { text: string };
    expect(msg.text).toContain("Ship it");
  });

  test("one count everywhere: the panel, the sidebar, the tab, the browser title and the bell", async ({ page }) => {
    await rig(page);
    if (!isMobile(page)) await page.setViewportSize({ width: 1600, height: 1000 });
    await signIn(page);
    await page.goto("/#/");
    await expect(page).toHaveTitle(/^\(3\) /);
    if (isMobile(page)) {
      // The phone's bell counts the list and opens it full screen.
      const bell = page.getByTestId("needs-you-bell");
      await expect(bell).toHaveText("3");
      await bell.click();
      await expect(page).toHaveURL(/#\/waiting$/);
      await expect(page.getByTestId("waiting-panel-count")).toHaveText("3");
      const rows = page.getByTestId("waiting-panel").locator(".wp-row, .wp-open, .wp-prompt");
      await expect(rows).toHaveCount(3);
      return;
    }
    const panel = page.getByTestId("waiting-panel");
    await expect(panel.getByTestId("waiting-panel-count")).toHaveText("3");
    // The list's order: the permission prompt, the agent's request, then the question.
    const keys = await panel.locator("[data-key]").evaluateAll((els) => els.map((e) => e.getAttribute("data-key")));
    expect(keys).toEqual(["p:rq-w6825", "d:dl-w6825", "w:w9901"]);
    // The sidebar's Needs you block: the same count, and its rows in the list's order.
    const side = page.getByRole("region", { name: "Needs you" });
    await expect(side.locator(".count")).toHaveText("3");
    await expect(side.locator(".attn-title")).toHaveText(["Honest co-op client", "Discord triage", "Belt splitter drops items"]);
    // The tab: the same three in its Waiting on you section.
    await page.goto("/#/dispatcher/waiting");
    await expect(page.getByTestId("waiting-tab").locator("h3").first()).toHaveText("Waiting on you · 3");
    // Between 861 and 1279 px: the header's "N waiting on you" opens the list as a page.
    await page.setViewportSize({ width: 1100, height: 900 });
    await page.goto("/#/");
    const btn = page.getByTestId("waiting-button");
    await expect(btn).toHaveText("3 waiting on you");
    await btn.click();
    await expect(page).toHaveURL(/#\/waiting$/);
    await expect(page.getByTestId("waiting-panel-count")).toHaveText("3");
  });
});
