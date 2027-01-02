import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { isLink } from "../server/fsLink.ts";
import { GONE_MS, GONE_PREFIX, MARKER, RETRY_MS, SlotCaches, UV_PRUNED, UV_SLOT_PRUNE_MS, lastTouched, slotCacheDir, slotCachesRoot } from "./slotCaches.ts";

/**
 * w8088 (lothsahn: "Shouldn't that cache clean up?"): the cache folders of sandboxes the pool no longer lists go once
 * untouched for GONE_MS, after what they downloaded goes back to the seed; a listed, young, linked or doubtful one stays.
 */

function tmp(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w8088-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const put = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
/** A slot's clone: a marker, a uv archive entry of its own, and a cargo home (never merged back). */
function clone(root: string, id: string, own = `${id}-wheel`) {
  const dir = slotCacheDir(root, id);
  put(path.join(dir, MARKER), JSON.stringify({ v: 1, made: 1, tools: ["uv", "cargo"] }));
  put(path.join(dir, "uv", "archive-v0", own, "file"), own);
  // w10379: the pointer uv writes beside it; an archive none names stays out of the seed
  put(path.join(dir, "uv", "wheels-v1", "pypi", own, "1.0-py3-none-any"), `archive-v0/${own}`);
  put(path.join(dir, "cargo", "registry", "src", "crate", "lib.rs"), "fn x() {}");
  return dir;
}
/** Every mtime under `dir` set `ms` into the past (a folder's last write). */
function age(dir: string, ms: number) {
  const when = new Date(Date.now() - ms);
  const walk = (p: string) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true }))
      if (e.isSymbolicLink()) continue;
      else if (e.isDirectory()) walk(path.join(p, e.name));
      else fs.utimesSync(path.join(p, e.name), when, when);
    fs.utimesSync(p, when, when);
  };
  walk(dir);
}

function pool(
  t: TestContext,
  ids: string[] | (() => Promise<{ id: string; idle: boolean }[]>),
  o: { removeTree?: (d: string) => Promise<void>; pruneBudgetMs?: number; now?: () => number; stillThere?: (id: string) => boolean } = {},
) {
  const root = tmp(t);
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"), "seed one");
  const log: string[] = [];
  const removed: string[] = [];
  const caches = new SlotCaches({
    root,
    setting: "warn",
    sandboxes: typeof ids === "function" ? ids : async () => ids.map((id) => ({ id, idle: false })),
    copy: async (src, dst) => fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true }),
    removeTree:
      o.removeTree ??
      (async (d) => {
        removed.push(path.basename(d));
        fs.rmSync(d, { recursive: true, force: true });
      }),
    log: (l) => log.push(l),
    now: o.now,
    pruneBudgetMs: o.pruneBudgetMs,
    stillThere: o.stillThere,
  });
  return { root, log, removed, caches };
}

/** The pool's own clones are made at the first ticks; the test then ages and inspects only the gone ones. */
async function settle(p: ReturnType<typeof pool>, n = 3) {
  for (let i = 0; i < n; i++) await p.caches.tick();
}

test("a gone sandbox's folder untouched for a day goes, after its new entries go back to the seed; a listed one stays", async (t) => {
  const p = pool(t, ["slot1"]);
  await settle(p);
  const gone = clone(p.root, "agent7");
  age(gone, GONE_MS + 3600_000);
  age(slotCacheDir(p.root, "slot1"), 30 * GONE_MS);
  const line = await p.caches.tick();
  assert.equal(fs.existsSync(gone), false, "the gone sandbox's folder is removed");
  assert.ok(fs.existsSync(path.join(slotCacheDir(p.root, "slot1"), MARKER)), "a listed sandbox's folder stays, however old");
  assert.equal(
    fs.readFileSync(path.join(p.root, "cache", "uv", "archive-v0", "agent7-wheel", "file"), "utf8"),
    "agent7-wheel",
    "what it downloaded is in the seed now, for the next clone",
  );
  assert.equal(fs.existsSync(path.join(p.root, "cache", "cargo", "registry")), false, "cargo is never merged back (w5616)");
  assert.match(line!, /removed the folders of 1 sandbox the pool no longer lists, each untouched for 24 h: agent7 \(2 new entries merged back first\) \(w8088\)/);
  assert.deepEqual(fs.readdirSync(slotCachesRoot(p.root)).sort(), ["slot1"], "no .ff-gone- leftover");
});

test("a gone sandbox's folder changed within the day stays, and the line counts it", async (t) => {
  const p = pool(t, ["slot1"]);
  await settle(p);
  const young = clone(p.root, "agent8");
  age(young, GONE_MS - 3600_000);
  const old = clone(p.root, "agent9");
  age(old, GONE_MS + 60_000);
  // one fresh file deep in an otherwise old folder keeps it (two levels down: the cache and its first level)
  const deep = clone(p.root, "agent10");
  age(deep, 10 * GONE_MS);
  put(path.join(deep, "uv", "fresh-v0"), "new");
  const line = await p.caches.tick();
  assert.ok(fs.existsSync(young));
  assert.ok(fs.existsSync(deep));
  assert.equal(fs.existsSync(old), false);
  assert.match(line!, /agent9.*; 2 more wait until they are that old \(w8088\)/);
});

test("an empty or failed answer from the pool removes nothing", async (t) => {
  const empty = pool(t, []);
  const a = clone(empty.root, "agent3");
  age(a, 30 * GONE_MS);
  await settle(empty);
  assert.ok(fs.existsSync(a), "no sandbox listed: nothing is judged gone");

  let fail = false;
  const failing = pool(t, async () => {
    if (fail) throw new Error("pool down");
    return [{ id: "slot1", idle: false }];
  });
  await settle(failing);
  const b = clone(failing.root, "agent4");
  age(b, 30 * GONE_MS);
  fail = true;
  await failing.caches.tick();
  assert.ok(fs.existsSync(b), "a pool read that failed this tick judges nothing gone");
  fail = false;
  await failing.caches.tick();
  assert.equal(fs.existsSync(b), false);
});

test("names compare without case, and a name no sandbox could have is left alone", async (t) => {
  const p = pool(t, ["Agent3", "slot1"]);
  await settle(p);
  const a = clone(p.root, "agent3");
  age(a, 30 * GONE_MS);
  const odd = path.join(slotCachesRoot(p.root), "not a sandbox!");
  put(path.join(odd, "f"));
  age(odd, 30 * GONE_MS);
  await p.caches.tick();
  assert.ok(fs.existsSync(a), "agent3 is Agent3's folder on a disk that ignores case");
  assert.ok(fs.existsSync(odd));
});

test("a link or junction is never followed: at a gone name, inside a gone folder, or at cache/slots itself", async (t) => {
  // a day on: the link planted now is old by then too
  const p = pool(t, ["slot1"], { now: () => Date.now() + 2 * GONE_MS });
  await settle(p);
  const outside = path.join(p.root, "outside");
  put(path.join(outside, "keep.txt"), "a person's file");
  const kind = process.platform === "win32" ? "junction" : "dir";
  // a link at a gone sandbox's name: left as it is (its target is not ours)
  const linked = path.join(slotCachesRoot(p.root), "agent5");
  fs.symlinkSync(outside, linked, kind);
  // a link inside a gone folder: the folder goes, the link goes as a link, its target stays
  const gone = clone(p.root, "agent6");
  fs.symlinkSync(outside, path.join(gone, "uv", "planted"), kind);
  await p.caches.tick();
  assert.equal(fs.existsSync(gone), false);
  assert.ok(isLink(linked), "the link at agent5 stays");
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "a person's file");

  // cache/slots itself a link: nothing under it is removed, and that is said once an hour
  const q = pool(t, ["slot9"]);
  const real = path.join(q.root, "elsewhere");
  const slots = slotCachesRoot(q.root);
  put(path.join(real, "agent1", "uv", "f"));
  age(path.join(real, "agent1"), 30 * GONE_MS);
  fs.symlinkSync(real, slots, kind);
  const line = await q.caches.pruneGone(new Set(["slot9"]));
  assert.match(line!, /is a link or junction, or lies below one; gone sandboxes' folders are left alone \(w8088\)/);
  assert.ok(fs.existsSync(path.join(real, "agent1", "uv", "f")));
  await q.caches.pruneGone(new Set(["slot9"]));
  assert.equal(q.log.filter((l) => l.includes("left alone (w8088)")).length, 1);
});

test("a remove that fails is tried again an hour later and holds up no other folder; a leftover .ff-gone- folder goes", async (t) => {
  let clock = Date.now() + 30 * GONE_MS;
  let refuse = true;
  const p = pool(t, ["slot1"], {
    now: () => clock,
    removeTree: async (d) => {
      if (refuse && d.includes("agent1-")) throw new Error("in use");
      fs.rmSync(d, { recursive: true, force: true });
    },
  });
  await settle(p);
  const a = clone(p.root, "agent1");
  const b = clone(p.root, "agent2");
  put(path.join(slotCachesRoot(p.root), `${GONE_PREFIX}agent0-5`, "uv", "f"));
  const line = await p.caches.tick();
  assert.match(line!, /: agent2 \(2 new entries merged back first\); failed, tried again in 60 min: agent1 \(in use\)/);
  assert.equal(fs.existsSync(b), false);
  assert.equal(fs.existsSync(a), false, "renamed away before the remove");
  const left = fs.readdirSync(slotCachesRoot(p.root)).filter((n) => n.startsWith(GONE_PREFIX));
  assert.deepEqual(left.map((n) => n.replace(/-\d+$/, "")), [`${GONE_PREFIX}agent1`], "the old .ff-gone-agent0 went; agent1's waits");
  refuse = false;
  await p.caches.tick();
  assert.equal(left.length, 1, "review w8191 A: not at the next tick, the leftover waits its hour");
  assert.ok(fs.readdirSync(slotCachesRoot(p.root)).includes(left[0]));
  clock += RETRY_MS;
  await p.caches.tick();
  assert.deepEqual(fs.readdirSync(slotCachesRoot(p.root)).sort(), ["slot1"], "the leftover goes once the hour is up");
});

test("one tick stops removing once its budget is spent; the next goes on", async (t) => {
  let clock = Date.now() + 30 * GONE_MS;
  const p = pool(t, ["slot1"], {
    now: () => clock,
    pruneBudgetMs: 1000,
    removeTree: async (d) => {
      clock += 2000;
      fs.rmSync(d, { recursive: true, force: true });
    },
  });
  await settle(p);
  for (const id of ["agent1", "agent2", "agent3"]) clone(p.root, id);
  await p.caches.tick();
  assert.equal(fs.readdirSync(slotCachesRoot(p.root)).length, 3, "one removed (slot1 and two left)");
  await p.caches.tick();
  await p.caches.tick();
  assert.deepEqual(fs.readdirSync(slotCachesRoot(p.root)), ["slot1"]);
});

test("lastTouched reads two levels down, never through a link, and an unreadable folder counts as now", (t) => {
  const d = tmp(t);
  put(path.join(d, "a", "b", "c"));
  age(d, 10 * GONE_MS);
  const old = lastTouched(d);
  assert.ok(Date.now() - old > 9 * GONE_MS);
  put(path.join(d, "a", "b", "deeper", "x"));
  fs.utimesSync(path.join(d, "a", "b"), new Date(old), new Date(old));
  assert.ok(Date.now() - lastTouched(d) > 9 * GONE_MS, "a change three levels down is not looked at");
  assert.equal(lastTouched(path.join(d, "missing")), Infinity);
  // a link (a junction on Windows) is never gone into: at the top it counts as in use, and its target is not walked
  const target = path.join(d, "target");
  put(path.join(target, "t"));
  const link = path.join(d, "link");
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  assert.equal(lastTouched(link), Infinity);
});

test("under off only gone sandboxes' folders go: nothing is cloned, a listed one stays", async (t) => {
  const p = pool(t, ["slot1"]);
  const off = new SlotCaches({
    root: p.root,
    setting: "off",
    sandboxes: async () => [{ id: "slot1", idle: true }],
    // the merge-back's copy only: under off nothing is cloned
    copy: async (src, dst) => {
      assert.ok(dst.includes(".ff-merge"), `only merge-back copies under off, not ${dst}`);
      fs.cpSync(src, dst, { recursive: true });
    },
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    log: () => undefined,
  });
  assert.equal(await off.tick(), undefined, "no cache/slots: nothing to do");
  const listed = clone(p.root, "slot1");
  const gone = clone(p.root, "agent2");
  age(listed, 30 * GONE_MS);
  age(gone, 30 * GONE_MS);
  assert.match((await off.tick())!, /: agent2 \(2 new entries merged back first\) \(w8088\)/);
  assert.ok(fs.existsSync(listed));
  assert.equal(fs.existsSync(gone), false);
});

test("each listed slot's uv clone gets uv cache prune once a day, one at a time; a failed one again in an hour", async (t) => {
  let clock = Date.now();
  const runs: string[] = [];
  let fail = false;
  let release!: () => void;
  const root = tmp(t);
  const log: string[] = [];
  const c = new SlotCaches({
    root,
    setting: "warn",
    sandboxes: async () => [],
    copy: async () => undefined,
    removeTree: async () => undefined,
    log: (l) => log.push(l),
    now: () => clock,
    pruneUv: (dir) => {
      runs.push(path.basename(path.dirname(dir)));
      return new Promise((r) => (release = () => r(fail ? { error: "busy" } : { bytes: 2 ** 30 })));
    },
  });
  for (const id of ["slot1", "slot2"]) {
    clone(root, id);
    fs.writeFileSync(path.join(slotCacheDir(root, id), MARKER), JSON.stringify({ v: 1, made: clock, tools: ["uv", "cargo"] }));
  }
  const ids = new Set(["slot1", "slot2", "slot3"]);
  assert.equal(c.pruneUvClones(ids), undefined, "a clone made just now (its marker) waits a day");
  clock += UV_SLOT_PRUNE_MS + 1;
  const first = c.pruneUvClones(ids)!;
  assert.equal(c.pruneUvClones(ids), first, "one at a time");
  release();
  await first;
  assert.deepEqual(runs, ["slot1"]);
  assert.match(log.at(-1)!, /uv cache prune of slot1's clone: freed 1\.00 GB \(w8088\)/);
  fail = true;
  const second = c.pruneUvClones(ids)!;
  release();
  await second;
  assert.deepEqual(runs, ["slot1", "slot2"], "slot3 has no clone");
  assert.equal(c.pruneUvClones(ids), undefined, "both pruned or waiting");
  clock += RETRY_MS + 1;
  fail = false;
  const again = c.pruneUvClones(ids)!;
  release();
  await again;
  assert.deepEqual(runs, ["slot1", "slot2", "slot2"], "the failed one an hour later; slot1 waits its day");
  // a uv clone that is a link is never pruned
  const linked = path.join(slotCacheDir(root, "slot1"), "uv");
  fs.rmSync(linked, { recursive: true, force: true });
  fs.symlinkSync(tmp(t), linked, process.platform === "win32" ? "junction" : "dir");
  clock += 2 * UV_SLOT_PRUNE_MS;
  const p = c.pruneUvClones(new Set(["slot1"]));
  assert.equal(p, undefined);
});

test("a seed over its cap loses its oldest entries older than 30 days down to 80%; Playwright is only said; once a day", async (t) => {
  const root = tmp(t);
  const now = Date.now();
  const log: string[] = [];
  const c = new SlotCaches({
    root,
    setting: "warn",
    sandboxes: async () => [],
    copy: async () => undefined,
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    log: (l) => log.push(l),
    now: () => now,
    seedCapBytes: 1000,
  });
  const npm = path.join(root, "cache", "npm", "_cacache", "content-v2");
  const kb = "x".repeat(200);
  // eight files of 200 bytes: 1600 over a 1000 cap; the oldest go to 800 or less, the young ones never
  for (let i = 0; i < 8; i++) {
    const f = path.join(npm, `e${i}`);
    put(f, kb);
    const when = new Date(now - (i < 6 ? (60 - i) * 86_400_000 : 86_400_000));
    fs.utimesSync(f, when, when);
  }
  const pw = path.join(root, "cache", "ms-playwright", "chromium-1");
  put(path.join(pw, "INSTALLATION_COMPLETE"), "");
  put(path.join(pw, "big"), "y".repeat(2000));
  // a NuGet package folder (a folder entry, by removeTree) over the cap and old goes whole
  const nu = path.join(root, "cache", "nuget", "packages", "pkg", "1.0.0");
  put(path.join(nu, ".nupkg.metadata"), "{}");
  put(path.join(nu, "pkg.nupkg"), "n".repeat(1200));
  const old = new Date(now - 90 * 86_400_000);
  fs.utimesSync(nu, old, old);
  const line = (await c.boundSeeds())!;
  assert.equal(fs.existsSync(nu), false, "the old package folder went");
  assert.ok(fs.existsSync(path.join(root, "cache", "nuget", "packages", "pkg")));
  assert.deepEqual(fs.readdirSync(npm).sort(), ["e4", "e5", "e6", "e7"], "the four oldest went: 800 of 1000 left");
  assert.match(line, /npm was 0\.00 GB, over its 0\.00 GB cap: removed its 4 oldest entries/);
  assert.match(line, /ms-playwright is 0\.00 GB, over its 0\.00 GB cap; its entries are not removed/);
  assert.ok(fs.existsSync(path.join(pw, "big")));
  assert.equal(await c.boundSeeds(), undefined, "once a day");
  assert.equal(log.length, 1);
});

test("a seed whose entries are all young stays over its cap, and says so", async (t) => {
  const root = tmp(t);
  const c = new SlotCaches({ root, setting: "warn", sandboxes: async () => [], copy: async () => undefined, removeTree: async () => undefined, log: () => undefined, seedCapBytes: 100 });
  for (let i = 0; i < 3; i++) put(path.join(root, "cache", "upm", `pkg${i}`, "f"), "z".repeat(100));
  assert.match((await c.boundSeeds())!, /upm was .*removed its 0 oldest entries, now .* \(the rest is younger than 30 days\)/);
  assert.equal(fs.readdirSync(path.join(root, "cache", "upm")).length, 3);
});

test("review w8126 1: a folder whose sandbox is still on disk stays whatever the list said; a throw keeps it too", async (t) => {
  const onDisk = new Set(["agent3"]);
  let boom = false;
  const p = pool(t, ["slot1"], {
    stillThere: (id) => {
      if (boom) throw new Error("cannot read");
      return onDisk.has(id);
    },
  });
  await settle(p);
  const kept = clone(p.root, "agent3");
  const gone = clone(p.root, "agent4");
  age(kept, 30 * GONE_MS);
  age(gone, 30 * GONE_MS);
  await p.caches.tick();
  assert.ok(fs.existsSync(kept), "agent3's light folder is on disk: a list that missed it (light.list() failed) removes nothing");
  assert.equal(fs.existsSync(gone), false);
  boom = true;
  const other = clone(p.root, "agent5");
  age(other, 30 * GONE_MS);
  await p.caches.tick();
  assert.ok(fs.existsSync(other), "a stillThere that throws keeps it");
});

test("w8088: a light folder's ensure does not wait for the gone sandboxes' removal, nor the removal for it", async (t) => {
  let ensured: string | undefined;
  let during = false;
  const p = pool(t, ["slot1"], {
    now: () => Date.now() + 30 * GONE_MS,
    removeTree: async (d) => {
      if (path.basename(d).startsWith(GONE_PREFIX) && ensured === undefined) {
        ensured = (await p.caches.ensure("slot2", 60_000)) ?? "";
        during = fs.existsSync(d);
      }
      fs.rmSync(d, { recursive: true, force: true });
    },
  });
  await settle(p);
  for (const id of ["agent1", "agent2", "agent3"]) clone(p.root, id);
  await p.caches.tick();
  assert.ok(during, "the ensure ran to its end while a gone folder was still being removed");
  assert.ok(fs.existsSync(path.join(slotCacheDir(p.root, "slot2"), MARKER)), "the light folder got its clones");
  const left = fs.readdirSync(slotCachesRoot(p.root)).filter((n) => n.startsWith("agent") || n.startsWith(GONE_PREFIX));
  assert.deepEqual(left, [], "all three gone folders went in that one tick");
});

test("w8088: a clone or refresh that never ends holds back neither the gone sandboxes' removal nor a line saying where it is", async (t) => {
  const root = tmp(t);
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"), "seed one");
  let clock = Date.now();
  const log: string[] = [];
  let copies = 0;
  const caches = new SlotCaches({
    root,
    setting: "warn",
    sandboxes: async () => [{ id: "slot1", idle: false }],
    // LothDesktop, 2026-12-04: the tick after the restart held for 70 minutes and more, writing nothing and logging nothing
    // only a clone's copy hangs (a gone folder's merge-back copies too, and goes on)
    copy: async (src, dst) => {
      if (!path.basename(dst).startsWith(".ff-new-")) return fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
      copies++;
      return new Promise<void>(() => undefined);
    },
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    log: (l) => log.push(l),
    now: () => clock,
  });
  const gone = clone(root, "agent7");
  age(gone, 2 * GONE_MS);
  // The first tick's clones' lane never ends; its gone lane does all the same (not awaited: the tick as a whole hangs).
  void caches.tick();
  // w11883: wait for both the clones' lane to enter copy and the gone lane to finish and clear `pruning` (removeAway
  // renames `gone` away before removeTree and `finally { this.pruning = false }`, so a fixed 50 ms sleep raced with the next tick).
  const firstTickDone = () =>
    copies === 1 && !fs.existsSync(gone) && log.some((l) => l.includes("agent7")) && !(caches as unknown as { pruning: boolean }).pruning;
  for (let i = 0; i < 200 && !firstTickDone(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(copies, 1, "the first tick is stuck in its copy");
  assert.equal(fs.existsSync(gone), false, "the gone folder went beside the stuck copy");
  assert.equal((caches as unknown as { pruning: boolean }).pruning, false, "the first tick's gone lane finished");
  // A later tick: it answers, removes another gone folder, and the stuck lane says where it is once STUCK_MS has passed.
  const later = clone(root, "agent8");
  age(later, 2 * GONE_MS);
  clock += 20 * 60_000;
  const quiet = await caches.tick();
  assert.equal(fs.existsSync(later), false, "a later tick removes gone folders while the first still hangs");
  assert.doesNotMatch(quiet ?? "", /clones' lane has run/, "nothing said before STUCK_MS");
  clock += 45 * 60_000;
  const line = await caches.tick();
  assert.match(line!, /the clones' lane has run 65 min \(since .*\), at slot1: copying the uv seed; no clone is made or refreshed until it ends, gone sandboxes' folders still go \(w8088\)/);
  clock += 10 * 60_000;
  assert.equal(await caches.tick(), undefined, "said hourly, not at every tick");
  assert.equal(copies, 1, "no second clone starts beside the stuck one");
  assert.equal(log.filter((l) => l.includes("clones' lane has run")).length, 1);
});

/** w8144: a SlotCaches over `root` whose uv prunes wait for `release`; `idle` says which listed sandboxes are idle. */
function uvPool(root: string, list: { id: string; idle: boolean }[], clock: () => number) {
  const runs: string[] = [];
  const releases: (() => void)[] = [];
  const log: string[] = [];
  const c = new SlotCaches({
    root,
    setting: "warn",
    sandboxes: async () => list,
    copy: async (src, dst) => fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true }),
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    log: (l) => log.push(l),
    now: clock,
    pruneUv: (dir) => {
      runs.push(path.basename(path.dirname(dir)));
      return new Promise((r) => releases.push(() => r({ bytes: 1 })));
    },
  });
  return { c, runs, log, release: () => releases.shift()?.() };
}

test("w8144 1: the last uv prune time is kept on disk, so a restarted daemon does not prune again within the day", async (t) => {
  const root = tmp(t);
  let clock = Date.now();
  clone(root, "slot1");
  const a = uvPool(root, [], () => clock);
  const first = a.c.pruneUvClones(new Set(["slot1"]))!;
  a.release();
  await first;
  assert.deepEqual(a.runs, ["slot1"]);
  assert.equal(fs.readFileSync(path.join(slotCacheDir(root, "slot1"), UV_PRUNED), "utf8"), String(clock));
  // a new daemon (nothing in memory) an hour later: kept time says the day is not up
  clock += RETRY_MS;
  const b = uvPool(root, [], () => clock);
  assert.equal(b.c.pruneUvClones(new Set(["slot1"])), undefined, "pruned an hour ago, by the daemon before");
  clock += UV_SLOT_PRUNE_MS;
  const again = b.c.pruneUvClones(new Set(["slot1"]))!;
  b.release();
  await again;
  assert.deepEqual(b.runs, ["slot1"], "a day after the kept time");
  // a time in the future or garbage is no time
  fs.writeFileSync(path.join(slotCacheDir(root, "slot1"), UV_PRUNED), "nonsense");
  const d = uvPool(root, [], () => clock + 2 * UV_SLOT_PRUNE_MS);
  const p = d.c.pruneUvClones(new Set(["slot1"]))!;
  assert.ok(p, "an unreadable kept time does not stop a prune");
  d.release();
  await p;
});

test("w8144 4: tick prunes only idle listed slots' uv clones, never a busy one's", async (t) => {
  const root = tmp(t);
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"), "seed one");
  const clock = Date.now();
  for (const id of ["busy1", "idle1"]) clone(root, id);
  // keep the refresh off both (just made per the marker), so only the prune is left to decide
  for (const id of ["busy1", "idle1"])
    fs.writeFileSync(path.join(slotCacheDir(root, id), MARKER), JSON.stringify({ v: 1, made: clock, tools: ["uv", "cargo"] }));
  const fresh = uvPool(root, [{ id: "busy1", idle: false }, { id: "idle1", idle: true }], () => clock + UV_SLOT_PRUNE_MS + 1);
  for (let i = 0; i < 3; i++) {
    await fresh.c.tick();
    fresh.release();
  }
  assert.deepEqual(fresh.runs, ["idle1"], "the busy slot is never pruned");
});

test("w8144 2: pass() leaves a slot alone while its uv clone is being pruned, and refreshes it after", async (t) => {
  const root = tmp(t);
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"), "seed one");
  const clock = Date.now();
  const p = uvPool(root, [{ id: "slot1", idle: true }], () => clock);
  const dir = clone(root, "slot1");
  await p.c.tick(); // the other tools' clones are made; then the clone is set a year old, so only a refresh is due
  const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8"));
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ ...marker, made: 1 }));
  const pruning = p.c.pruneUvClones(new Set(["slot1"]))!;
  assert.ok(pruning);
  await p.c.tick();
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8")).made, 1, "no refresh while uv prunes the clone");
  p.release();
  await pruning;
  await p.c.tick();
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8")).made, 1, "refreshed once the prune ended");
});

test("w8144 5: a gone folder's merge-back never creates anything through a link planted at cache/<tool>", async (t) => {
  const p = pool(t, ["slot1"]);
  await settle(p);
  const outside = tmp(t);
  // the seed is cache/nuget/packages; the link is planted one level up, where a recursive mkdir made packages through it
  const nuget = path.join(p.root, "cache", "nuget");
  fs.rmSync(nuget, { recursive: true, force: true });
  fs.symlinkSync(outside, nuget, process.platform === "win32" ? "junction" : "dir");
  const gone = clone(p.root, "agent7");
  put(path.join(gone, "nuget", "packages", "some.package", "1.0.0", "some.package.nuspec"), "<package/>");
  age(gone, GONE_MS + 60_000);
  await p.caches.tick();
  assert.deepEqual(fs.readdirSync(outside), [], "nothing created through the link");
  assert.ok(isLink(nuget), "the link itself is left");
  assert.ok(!fs.existsSync(gone), "the gone folder still goes");
});

test("review w8184 1: a leftover .ff-gone- folder whose remove runs out of time stops no gone sandbox, waits an hour and is named", async (t) => {
  let clock = Date.now() + 30 * GONE_MS;
  const tries: string[] = [];
  const p = pool(t, ["slot1"], {
    now: () => clock,
    pruneBudgetMs: 5 * 60_000,
    removeTree: async (d) => {
      if (path.basename(d).startsWith(`${GONE_PREFIX}agent0-`)) {
        tries.push(d);
        clock += 30 * 60_000; // an rd that ran to its limit and left the folder
        return;
      }
      fs.rmSync(d, { recursive: true, force: true });
    },
  });
  await settle(p);
  put(path.join(slotCachesRoot(p.root), `${GONE_PREFIX}agent0-5`, "uv", "f"));
  const b = clone(p.root, "agent2");
  const line = await p.caches.tick();
  assert.equal(fs.existsSync(b), false, "the gone sandbox goes before the leftover is tried");
  assert.match(line!, /: agent2 .*; failed, tried again in 60 min: the leftover \.ff-gone-agent0-5 \(still there after removing it\)/);
  clock += 10 * 60_000;
  await p.caches.tick();
  assert.equal(tries.length, 1, "not tried again within the hour");
  clock += RETRY_MS;
  await p.caches.tick();
  assert.equal(tries.length, 2, "tried again after the hour");
});

test("review w8184 4: a light folder's ensure leaves a slot alone while its uv clone is being pruned", async (t) => {
  const root = tmp(t);
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"), "seed one");
  const clock = Date.now();
  const p = uvPool(root, [{ id: "slot1", idle: true }], () => clock);
  const dir = clone(root, "slot1");
  await p.c.tick();
  const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8"));
  fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ ...marker, made: 1 }));
  const pruning = p.c.pruneUvClones(new Set(["slot1"]))!;
  assert.ok(pruning);
  assert.equal(await p.c.ensure("slot1"), undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8")).made, 1, "no refresh while uv prunes the clone");
  p.release();
  await pruning;
  assert.ok(await p.c.ensure("slot1"), "refreshed once the prune ended");
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8")).made, 1);
});

test("review w8191 A: a gone sandbox whose remove runs out of time waits an hour as a leftover too, not one tick", async (t) => {
  let clock = Date.now() + 30 * GONE_MS;
  const tries: string[] = [];
  const p = pool(t, ["slot1"], {
    now: () => clock,
    removeTree: async (d) => {
      if (path.basename(d).startsWith(`${GONE_PREFIX}agent1-`)) {
        tries.push(d);
        return; // an rd that ran to its limit and left the folder
      }
      fs.rmSync(d, { recursive: true, force: true });
    },
  });
  await settle(p);
  clone(p.root, "agent1");
  await p.caches.tick();
  assert.equal(tries.length, 1);
  clock += 10 * 60_000;
  await p.caches.tick();
  assert.equal(tries.length, 1, "the renamed folder is not tried again at the next tick");
  clock += RETRY_MS;
  await p.caches.tick();
  assert.equal(tries.length, 2, "tried again after the hour");
});

test("review w8191 B: a leftover .ff-gone- name that is a link or junction, or a file, is never removed or gone into", async (t) => {
  const p = pool(t, ["slot1"]);
  await settle(p);
  const slots = slotCachesRoot(p.root);
  const outside = tmp(t);
  put(path.join(outside, "keep", "f"), "keep");
  fs.symlinkSync(outside, path.join(slots, `${GONE_PREFIX}linked-1`), process.platform === "win32" ? "junction" : "dir");
  put(path.join(slots, `${GONE_PREFIX}file-1`), "a file");
  put(path.join(slots, `${GONE_PREFIX}plain-1`, "uv", "f"), "x");
  await p.caches.tick();
  assert.deepEqual(p.removed.filter((n) => n.startsWith(GONE_PREFIX)), [`${GONE_PREFIX}plain-1`]);
  assert.ok(fs.existsSync(path.join(outside, "keep", "f")), "the link's target keeps its files");
  assert.ok(isLink(path.join(slots, `${GONE_PREFIX}linked-1`)), "the link itself is left");
  assert.ok(fs.existsSync(path.join(slots, `${GONE_PREFIX}file-1`)), "the file is left");
});
