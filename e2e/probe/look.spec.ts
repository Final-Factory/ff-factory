import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { PROBE_REPLY } from "../../server/probeChat.ts";
import { PICKER_ASK } from "./pickerCheck.ts";
import { portalViewsCheck } from "./portalViewsCheck.ts";

/**
 * w8988: `fffctl user probe --projects final-factory,... [--owner] --browser look --by LOGIN` (server/liveBrowser.ts): how
 * the All projects view looks on the real portal after w8938's fixes (#2155, #2161, #2169), at a desktop size and a phone
 * size, as who manages the portal (--owner: the Settings gear is theirs; the admin's bar adds only "+") or as a member.
 * Five looks, each with its stills and `measured:` lines:
 *
 * 1. the first load: 2 s after the page opens, what answered shows and the rest is named as still being read (#2161);
 * 2. the tab bar: every name whole, an arrow at the end that runs past the screen, a tap moving it on to a tab's edge, the
 *    Settings gear in view for who manages the portal, and a project's own page with its tab in view;
 * 3. the notes after a send to two projects: on a phone one joined card under the bars, clear of the message box, and a
 *    refused send's red edge;
 * 4. the "Which project is this for?" panel: the message a quote in the text colour behind a rule, the reason smaller and
 *    grey under it, Cancel at the end of its row; for the hub's owner the portal first, outlined, with a Recommended chip.
 * 5. w8997: All projects' own Dispatcher and Workers (for who manages the portal; a member has none): the requests and
 *    workers they list, each checked against the portal's ledger in /api/state, and the dispatcher's Conversation.
 *
 * w9008 (PR #2213, ben's request): who manages the portal no longer gets this view on All projects but the master
 * orchestrator's own chat (the standard Shell: no picker, no "Sent to" notes, nothing read from each project), so for an
 * --owner run looks 1, 3 and 4 say so in a `measured:` line and skip; the tab bar is the same for both. A member keeps the
 * view. Each failure is printed as a `measured: FAIL` line too, so a relayed run keeps why.
 *
 * Every send is the probe's own: its orchestrator never runs (server/probeChat.ts) and its router asks no model
 * (server/masterRouter.ts PROBE_WHY). Two things are answered in the browser and reach no server: the router's answer for
 * the two-project send, and the refusal. Checks are soft, so one look that fails still leaves the stills of the rest.
 */
const out = process.env.FFF_LIVE_OUT;
const projects = (process.env.FFF_LIVE_PROJECTS ?? "")
  .split(",")
  .filter(Boolean);
const HUB = "final-factory";

type Rect = { x: number; y: number; width: number; height: number };
const rect = async (l: Locator): Promise<Rect> => (await l.boundingBox())!;
const right = (r: Rect) => r.x + r.width;
const bottom = (r: Rect) => r.y + r.height;
const meet = (a: Rect, b: Rect) =>
  a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a);
const style = (l: Locator, prop: string) =>
  l.evaluate((e, p) => getComputedStyle(e).getPropertyValue(p), prop);
const px = (n: number) => Math.round(n * 10) / 10;

const stiller = (page: Page, name: string) => {
  let n = 0;
  return async (step: string) => {
    if (out)
      await page.screenshot({
        path: path.join(
          out,
          `${name}-${String(++n).padStart(2, "0")}-${step}.png`,
        ),
        animations: "disabled",
      });
  };
};
const phone = (page: Page) => page.viewportSize()!.width < 700;
/** Who manages the portal (the admin, or the portal grant an --owner probe holds): the Settings gear is theirs. */
const manages = async (page: Page) => {
  const j = (await (await page.request.get("/api/projects")).json()) as {
    admin?: boolean;
    portal?: boolean;
  };
  return { gear: !!(j.admin || j.portal), admin: !!j.admin };
};
/** w9008: a member's All projects view, or the master orchestrator's chat of who manages the portal. */
const allProjects = (page: Page) =>
  page.getByTestId("master-view").or(page.locator(".orch")).first();
/** w9008: who manages the portal has no All projects view to look at, only its orchestrator's chat. */
const ownerSkip = async (page: Page, what: string, name: string) => {
  if (!(await manages(page)).gear) return false;
  // A hub with no portal orchestrator for them (CI's e2e server) still shows them the view.
  await openHub(page);
  if (await page.getByTestId("master-view").count()) return false;
  console.log(
    `measured: ${name} ${what}: not shown to who manages the portal since w9008 (PR #2213): All projects is their master orchestrator's chat`,
  );
  return true;
};
const openHub = async (page: Page) => {
  await page.goto("/");
  await page.getByTestId("project-tab-all").click();
  await expect(allProjects(page)).toBeVisible();
  const chat = page.getByRole("tab", { name: "Chat" });
  if (await chat.isVisible()) await chat.click();
};
const composer = (page: Page) => page.locator(".master-composer");
const say = async (page: Page, words: string, to = "") => {
  await page.getByTestId("master-to").selectOption(to);
  await composer(page).locator(".composer-input").fill(words);
  await composer(page)
    .getByRole("button", { name: "Send", exact: true })
    .click();
};

/** What the view shows: only "Reading your projects…", or lines; and the row naming what is still being read. */
const shownNow = async (page: Page) => {
  const empty = await page.getByText("Reading your projects…").isVisible();
  const reading = page
    .getByTestId("master-chat-still")
    .or(page.getByTestId("master-still"));
  return {
    empty,
    still: (await reading.count())
      ? ((await reading.first().textContent()) ?? "").trim()
      : "",
  };
};

test.skip(projects.length < 2, "All projects needs two projects or more");

test.afterEach(async ({}, info) => {
  for (const e of info.errors)
    console.log(
      `measured: FAIL ${info.project.name} "${info.title}": ${(
        e.message ?? String(e.value)
      )
        .replace(/\u001b\[[0-9;]*m/g, "")
        .split("\n")
        .filter(Boolean)
        .slice(0, 3)
        .join(" | ")
        .slice(0, 400)}`,
    );
});

test("first load: what answered after 2 s, and what is still being read", async ({
  page,
}, info) => {
  const still = stiller(page, `${info.project.name}-load`);
  if (await ownerSkip(page, "first load", info.project.name)) {
    await openHub(page);
    await still("owner-chat");
    return;
  }
  // As it comes: the time the view takes to show anything on this portal.
  const t0 = Date.now();
  await page.goto("/");
  await page.getByTestId("project-tab-all").click();
  await expect(page.getByTestId("master-view")).toBeVisible();
  await page.waitForTimeout(Math.max(0, 2000 - (Date.now() - t0)));
  const plain = await shownNow(page);
  console.log(
    `measured: ${info.project.name} first load at 2 s: ${plain.empty ? 'still only "Reading your projects…"' : "lines shown"}${plain.still ? `, "${plain.still}"` : ", nothing named as still being read"}`,
  );
  await still("as-it-comes");
  expect
    .soft(plain.empty, "after 2 s the view shows what has answered")
    .toBe(false);
});

test("the tab bar: whole names, its arrows, a tap, the gear", async ({
  page,
}, info) => {
  const still = stiller(page, `${info.project.name}-tabs`);
  const who = await manages(page);
  const role = who.admin ? "admin" : who.gear ? "manages the portal" : "member";
  await openHub(page);
  const strip = page.getByTestId("project-tabs");
  const more = page.getByTestId("project-tabs-more");
  const earlier = page.getByTestId("project-tabs-earlier");
  const gear = page.getByTestId("portal-settings-open");
  const tabs = strip.locator(
    '[data-testid^="project-tab-"]:not([data-testid^="project-tab-waiting-"])',
  );
  const view = page.viewportSize()!;
  await page.waitForTimeout(500);

  /** Each tab as the bar shows it: whole in view, partly (how much), or out of sight; and whether its name is cut. */
  const shown = async () => {
    const s = await rect(strip);
    const m =
      (await more.count()) && (await more.isVisible())
        ? await rect(more)
        : undefined;
    const e =
      (await earlier.count()) && (await earlier.isVisible())
        ? await rect(earlier)
        : undefined;
    const g =
      (await gear.count()) && (await gear.isVisible())
        ? await rect(gear)
        : undefined;
    const lo = e ? right(e) : s.x;
    const hi = Math.min(m ? m.x : right(s), g ? g.x : right(s), view.width);
    const rows: string[] = [];
    let cutNames = 0;
    for (const t of await tabs.all()) {
      const r = await rect(t);
      const label = await t.evaluate((el) =>
        (
          el.querySelector(".project-tab-name")?.textContent ||
          el.getAttribute("aria-label") ||
          el.getAttribute("data-testid") ||
          "?"
        )
          .replace(/\s+/g, " ")
          .trim(),
      );
      const cut = await t.evaluate((el) =>
        [el, ...el.querySelectorAll("*")].some(
          (x) =>
            x.scrollWidth > x.clientWidth + 1 &&
            getComputedStyle(x).overflow !== "visible",
        ),
      );
      if (cut) cutNames++;
      const seen = Math.max(0, Math.min(right(r), hi) - Math.max(r.x, lo));
      const where =
        seen >= r.width - 0.5
          ? "whole"
          : seen > 0
            ? `partly ${px(seen)} of ${px(r.width)} px`
            : "out of sight";
      rows.push(`${label}: ${where}${cut ? ", name cut" : ""}`);
    }
    return {
      rows,
      cutNames,
      overflow: await strip.evaluate((x) => x.scrollWidth > x.clientWidth + 1),
      m,
      e,
      g,
      at: await strip.evaluate((x) => x.scrollLeft),
    };
  };

  const rest = await shown();
  console.log(
    `measured: ${info.project.name} tab bar at rest (${role}): ${rest.rows.join("; ")}; arrows: ${rest.e ? "Earlier " : ""}${rest.m ? "More" : rest.e ? "" : "none"}; gear ${rest.g ? `in view at x ${px(rest.g.x)}–${px(right(rest.g))} of ${view.width}` : "not shown"}`,
  );
  await still("at-rest");
  expect.soft(rest.cutNames, "no tab name is cut").toBe(0);
  expect.soft(!!rest.e, 'no "Earlier projects" arrow at the start').toBe(false);
  expect
    .soft(
      !!rest.m,
      rest.overflow
        ? 'the bar runs past the screen: a "More projects" arrow'
        : "the bar fits: no arrow",
    )
    .toBe(rest.overflow);
  if (who.gear) {
    expect
      .soft(!!rest.g, "the Settings gear is shown to who manages the portal")
      .toBe(true);
    if (rest.g)
      expect
        .soft(
          right(rest.g) <= view.width + 0.5 && rest.g.x >= 0,
          "the gear is in view",
        )
        .toBe(true);
  } else
    expect.soft(await gear.count(), "a member has no Settings gear").toBe(0);
  if (rest.m) {
    await expect.soft(more).toHaveAttribute("aria-label", /More projects/);
    console.log(
      `measured: ${info.project.name} the "More projects" arrow is ${px(rest.m.width)}×${px(rest.m.height)} px`,
    );
    // One tap: the bar moves on and comes to rest at a tab's edge.
    await more.click();
    await expect
      .poll(() => strip.evaluate((x) => x.scrollLeft))
      .not.toBe(rest.at);
    let last = -1;
    for (let same = 0, i = 0; i < 60 && same < 2; i++) {
      const now = await strip.evaluate((x) => x.scrollLeft);
      same = now === last ? same + 1 : 0;
      last = now;
      await page.waitForTimeout(100);
    }
    const tapped = await shown();
    console.log(
      `measured: ${info.project.name} tab bar after one tap (${role}): ${tapped.rows.join("; ")}; arrows: ${tapped.e ? "Earlier " : ""}${tapped.m ? "More" : ""}; moved ${px(tapped.at - rest.at)} px`,
    );
    await still("after-one-tap");
    expect
      .soft(!!tapped.e, 'an "Earlier projects" arrow for the way back')
      .toBe(true);
    if (tapped.e) {
      await expect
        .soft(earlier)
        .toHaveAttribute("aria-label", /Earlier projects/);
      const edges = await tabs.evaluateAll((ts) =>
        ts.map((t) => t.getBoundingClientRect().left),
      );
      const e = tapped.e;
      const gap = Math.min(
        ...edges.map((x) => Math.abs(x - right(e))),
        ...edges.map((x) => Math.abs(x - e.x)),
      );
      console.log(
        `measured: ${info.project.name} after the tap the nearest tab edge is ${px(gap)} px from the arrow`,
      );
      if (tapped.m)
        expect.soft(gap, "the bar stops at a tab edge").toBeLessThanOrEqual(2);
      else {
        // At the strip's end its own end stops it sooner (ProjectTabs.tsx `page`): the last tab is whole there.
        const end = await strip.evaluate(
          (x) => x.scrollWidth - x.clientWidth - x.scrollLeft,
        );
        console.log(
          `measured: ${info.project.name} after the tap the bar is ${px(end)} px from its end, so it stops there, not at a tab edge`,
        );
        expect
          .soft(end, "short of a tab edge only at the bar's end")
          .toBeLessThanOrEqual(1);
        expect
          .soft(tapped.rows.at(-1) ?? "", "the last tab is whole at the end")
          .toMatch(/: whole/);
      }
    }
  }

  // A project's own page: its tab is in view when the page loads, clear of the arrows.
  const last = projects.filter((p) => p !== HUB).at(-1)!;
  await page.goto(`/p/${last}/`);
  const tab = page.getByTestId(`project-tab-${last}`);
  await expect(tab).toBeVisible();
  await page.waitForTimeout(800);
  const t = await rect(tab);
  const m = (await more.count()) ? await rect(more) : undefined;
  const e = (await earlier.count()) ? await rect(earlier) : undefined;
  const g = (await gear.count()) ? await rect(gear) : undefined;
  const clear =
    t.x >= (e ? right(e) : 0) - 0.5 &&
    right(t) <=
      Math.min(m ? m.x : view.width, g ? g.x : view.width, view.width) + 0.5;
  console.log(
    `measured: ${info.project.name} ${last}'s own page: its tab at x ${px(t.x)}–${px(right(t))} of ${view.width}, ${clear ? "whole and clear of the arrows" : "not whole in view"}`,
  );
  await still(`${last}-page`);
  expect.soft(clear, `${last}'s tab is in view when its page loads`).toBe(true);
});

test("All projects' own Dispatcher and Workers (w8997)", async ({
  page,
}, info) => {
  const still = stiller(page, `${info.project.name}-portal-views`);
  const who = await manages(page);
  const r = await portalViewsCheck(page, { manages: who.gear, still });
  if (r.member) {
    console.log(
      `measured: ${info.project.name} as a member: no All projects Dispatcher or Workers`,
    );
    return;
  }
  const few = (ids: string[]) =>
    ids.slice(0, 8).join(", ") + (ids.length > 8 ? ", …" : "") || "none";
  console.log(
    `measured: ${info.project.name} All projects Dispatcher lists ${r.rows.length} request(s) (${few(r.rows)}) of the portal ledger's ${r.portal}; not the portal's: ${few(r.strayRows)}`,
  );
  console.log(
    `measured: ${info.project.name} All projects Workers shows ${r.cards.length} worker(s) on ${few([...new Set(r.cards)])}; on a request not the portal's: ${few(r.strayCards)} (the project's ledger holds ${r.project})`,
  );
});

test.describe("All projects: the notes and the picker", () => {
  test.use({ serviceWorkers: "block" });

  test("first load with one project late: the rest shows, the late one is named", async ({
    page,
  }, info) => {
    const still = stiller(page, `${info.project.name}-load-late`);
    if (
      await ownerSkip(
        page,
        "first load with one project late",
        info.project.name,
      )
    )
      return;
    // One project held back 8 s (its read answered in the browser late, the real answer): what answered shows, and the
    // late one is named.
    const late = projects.filter((p) => p !== HUB).at(-1)!;
    await page.route(new RegExp(`/p/${late}/api/for-me`), async (route) => {
      await new Promise((r) => setTimeout(r, 8000));
      await route.continue().catch(() => undefined);
    });
    const t1 = Date.now();
    await page.goto("/");
    await page.getByTestId("project-tab-all").click();
    await expect(page.getByTestId("master-view")).toBeVisible();
    await page.waitForTimeout(Math.max(0, 2300 - (Date.now() - t1)));
    const held = await shownNow(page);
    const name =
      (
        await page
          .getByTestId(`project-tab-${late}`)
          .locator(".project-tab-name")
          .first()
          .textContent()
      )?.trim() || late;
    console.log(
      `measured: ${info.project.name} first load at 2 s with ${late} held back: ${held.empty ? 'still only "Reading your projects…"' : "lines shown"}, "${held.still}"`,
    );
    await still("one-held-back");
    expect
      .soft(
        held.empty,
        "with one project late, the view shows the rest after 2 s",
      )
      .toBe(false);
    expect
      .soft(held.still, "the late project is named as still being read")
      .toContain(name);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("the notes after a send to two projects", async ({ page }, info) => {
    const still = stiller(page, `${info.project.name}-notes`);
    if (
      await ownerSkip(
        page,
        "the notes after a send to two projects",
        info.project.name,
      )
    )
      return;
    const [a, b] = projects;
    const names: Record<string, string> = {};
    await openHub(page);
    for (const p of [a, b])
      names[p] = (
        (await page.getByTestId(`project-tab-${p}`).textContent()) ?? p
      ).trim();
    // The router's answer, in the browser: both projects, sure. The sends themselves are the probe's own.
    await page.route("**/api/master/route", (route) =>
      route.fulfill({
        json: { projects: [a, b], sure: true, why: "", by: "model" },
      }),
    );
    const look = async (step: string) => {
      const toasts = page.getByTestId("master-view").locator(".toast");
      await expect(toasts).toHaveCount(2, { timeout: 20_000 });
      await toasts
        .last()
        .evaluate((e) => Promise.all(e.getAnimations().map((x) => x.finished)));
      const box = await rect(composer(page));
      const bars = phone(page)
        ? await rect(page.locator(".master-switch"))
        : await rect(page.getByTestId("project-tabs"));
      const rs = await Promise.all((await toasts.all()).map(rect));
      const joined = rs.length === 2 && Math.abs(rs[1].y - bottom(rs[0])) <= 1;
      const over = rs.some((r) => meet(r, box));
      const under = rs.every((r) => r.y >= bottom(bars) - 0.5);
      // A line of the chat partly behind a note: one that meets a note and is not wholly under it.
      const lines = await page
        .getByTestId("master-lines")
        .locator('[data-testid^="master-line-"]')
        .all();
      let partly = 0;
      for (const l of lines) {
        const r = await l.boundingBox();
        if (
          r &&
          rs.some(
            (t) =>
              meet(t, r) && !(r.y >= t.y && bottom(r) <= bottom(rs.at(-1)!)),
          )
        )
          partly++;
      }
      console.log(
        `measured: ${info.project.name} notes (${step}): ${rs.map((r) => `${px(r.x)},${px(r.y)} ${px(r.width)}×${px(r.height)}`).join(" / ")}; ${joined ? "one joined card" : "separate cards"}; ${under ? "under the bars" : "over the bars"}; ${over ? "OVER the message box" : "clear of the message box"}; chat lines partly under a note: ${partly}`,
      );
      await still(step);
      expect.soft(over, "a note is never over the message box").toBe(false);
      if (phone(page)) {
        expect
          .soft(joined, "on a phone the notes are one joined card")
          .toBe(true);
        expect
          .soft(under, "under the tab bar and the Chat / Waiting switch")
          .toBe(true);
        expect
          .soft(rs[0].y - bottom(bars), "at the top, just under the switch")
          .toBeLessThan(24);
      }
      return toasts;
    };

    await say(
      page,
      `probe look: one message for ${names[a]} and ${names[b]} at ${new Date().toISOString()}`,
    );
    const sent = await look("sent-to-two");
    await expect
      .soft(sent.first())
      .toContainText(/Sent to your orchestrator in/);
    const lines = page.getByTestId("master-lines");
    await expect
      .soft(
        lines
          .locator(`[data-testid^="master-line-${a}-"]`, {
            hasText: PROBE_REPLY,
          })
          .last(),
      )
      .toBeVisible({ timeout: 20_000 });
    await expect(sent).toHaveCount(0, { timeout: 20_000 });

    // The second project's send refused, in the browser (nothing reaches it): the joined card keeps a red edge.
    await page.route(new RegExp(`/p/${b}/api/sessions/o/message`), (route) =>
      route.fulfill({
        status: 409,
        json: {
          error: `${names[b]}’s orchestrator is restarting (probe look: answered in the browser)`,
        },
      }),
    );
    await say(
      page,
      `probe look: a second message for ${names[a]} and ${names[b]} at ${new Date().toISOString()}`,
    );
    const refused = await look("one-refused");
    const error = page.getByTestId("master-view").locator(".toast-error");
    await expect.soft(error).toHaveCount(1);
    if (await error.count()) {
      const sides = await Promise.all(
        ["top", "right", "bottom", "left"].map((s) =>
          style(error, `border-${s}-color`),
        ),
      );
      console.log(
        `measured: ${info.project.name} the refused note's edge: ${sides.join(" / ")}`,
      );
      for (const s of sides)
        expect.soft(s, "a red edge on every side").toContain("255, 95, 95");
    }
    await expect.soft(refused.first()).not.toHaveClass(/toast-error/);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("the Which project panel", async ({ page }, info) => {
    const still = stiller(page, `${info.project.name}-picker`);
    const who = await manages(page);
    if (
      await ownerSkip(
        page,
        'the "Which project is this for?" panel',
        info.project.name,
      )
    )
      return;
    await openHub(page);
    await say(page, PICKER_ASK);
    const panel = page.getByTestId("master-ask");
    await expect(panel, "the panel asks which project").toBeVisible({
      timeout: 30_000,
    });
    await page.waitForTimeout(300);
    await still("panel");
    const quote = panel.getByTestId("master-ask-quote");
    const reason = panel.locator(".master-ask-why");
    const question = panel.locator(".master-ask-q");
    await expect.soft(quote).toHaveText(PICKER_ASK);
    const text = await panel.evaluate((e) => {
      const s = e.appendChild(document.createElement("span"));
      s.style.color = "var(--text)";
      const c = getComputedStyle(s).color;
      s.remove();
      return c;
    });
    const q = {
      color: await style(quote, "color"),
      size: parseFloat(await style(quote, "font-size")),
      rule: await style(quote, "border-left-width"),
    };
    const r = (await reason.count())
      ? {
          color: await style(reason, "color"),
          size: parseFloat(await style(reason, "font-size")),
          text: (await reason.textContent())?.trim(),
        }
      : undefined;
    console.log(
      `measured: ${info.project.name} picker: quote ${q.color} at ${q.size}px, rule ${q.rule} (text colour ${text}); reason ${r ? `${r.color} at ${r.size}px: "${r.text}"` : "none"}`,
    );
    expect.soft(q.color, "the message is in the text colour").toBe(text);
    expect.soft(parseFloat(q.rule), "a 2 px rule beside it").toBe(2);
    expect.soft(!!r, "the router's reason shows").toBe(true);
    if (r) {
      expect.soft(r.size, "the reason is smaller").toBeLessThan(q.size);
      expect
        .soft(r.color, "the reason is grey, not the text colour")
        .not.toBe(text);
      expect
        .soft(
          bottom(await rect(quote)) <= (await rect(reason)).y + 0.5,
          "the reason is under the message",
        )
        .toBe(true);
    }
    expect
      .soft(
        bottom(await rect(question)) <= (await rect(quote)).y + 0.5,
        "the question, then the message",
      )
      .toBe(true);
    const cancel = panel.getByRole("button", { name: "Cancel", exact: true });
    const row = cancel.locator("xpath=..");
    const [c, w] = [await rect(cancel), await rect(row)];
    const inner =
      right(w) -
      parseFloat(await style(row, "padding-right")) -
      parseFloat(await style(row, "border-right-width"));
    console.log(
      `measured: ${info.project.name} picker: Cancel ends ${px(inner - right(c))} px from its row's end`,
    );
    expect
      .soft(Math.abs(right(c) - inner), "Cancel is at the end of its row")
      .toBeLessThanOrEqual(1);

    const choices = panel.locator(".master-ask-choices button");
    const first = choices.first();
    const firstId = await first.getAttribute("data-testid");
    const cls = (await first.getAttribute("class")) ?? "";
    const bg = await style(first, "background-color");
    const chip = first.locator(".chip", { hasText: /Recommended/i });
    console.log(
      `measured: ${info.project.name} picker: first choice ${firstId} "${(await first.innerText()).replace(/\s+/g, " ").trim()}", class "${cls}", background ${bg}, Recommended chip ${(await chip.count()) ? "yes" : "no"}`,
    );
    if (who.gear || firstId === "master-ask-portal") {
      expect
        .soft(firstId, "the hub's owner gets the portal first")
        .toBe("master-ask-portal");
      expect
        .soft(cls, "outlined (btn-rec), not the bright primary")
        .toMatch(/btn-rec/);
      expect.soft(cls).not.toMatch(/btn-primary/);
      expect.soft(await chip.count(), "a Recommended chip").toBe(1);
    }
    for (const b of await panel
      .locator(
        '.master-ask-choices [data-testid^="master-ask-"]:not([data-testid="master-ask-portal"])',
      )
      .all())
      expect
        .soft(
          (await b.getAttribute("class")) ?? "",
          "a project button is not highlighted",
        )
        .not.toMatch(/btn-rec|btn-primary/);
    const wide = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect.soft(wide, "no sideways scroll").toBeLessThanOrEqual(1);
    await cancel.click();
    await expect.soft(panel).toHaveCount(0);
  });
});
