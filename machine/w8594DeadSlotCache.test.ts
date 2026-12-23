import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { DEAD_MS, GONE_MS, MARKER, SlotCaches, deadSlotCacheMode, deadSlotCacheModeLine, slotCacheDir, type DeadSlotCacheMode } from "./slotCaches.ts";
import { judgePath, type CleanupFacts } from "../server/cleanupFolders.ts";

/**
 * w8594 (lothsahn: "why did they not get cleaned up by the daemon automatically?"): LothDesktop's V: held 18 dead light-folder
 * slot caches (2.6 to 13.8 GB each) the w8088 gone rule never judged, since a light folder stays listed (idle) and its id is
 * reused. A light folder's cache untouched DEAD_MS, with no worker running or waited for in it, is dead: warn logs it once
 * and lists it in ff-leftovers as a KEEP row that says so, on removes it, off is the way back. Game sandboxes' warm caches always stay.
 */

function tmp(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w8594-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const put = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
function clone(root: string, id: string) {
  const dir = slotCacheDir(root, id);
  put(path.join(dir, MARKER), JSON.stringify({ v: 1, made: 1, tools: ["uv", "cargo"] }));
  put(path.join(dir, "uv", "archive-v0", `${id}-wheel`, "file"), id);
  // w10379: the pointer uv writes beside it; an archive none names stays out of the seed
  put(path.join(dir, "uv", "wheels-v1", "pypi", `${id}-wheel`, "1.0-py3-none-any"), `archive-v0/${id}-wheel`);
  put(path.join(dir, "cargo", "registry", "src", "crate", "lib.rs"), "fn x() {}");
  return dir;
}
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

type Sb = { id: string; idle: boolean };
function keeper(t: TestContext, mode: DeadSlotCacheMode | undefined, list: Sb[], o: { inUse?: (id: string) => boolean; stillThere?: (id: string) => boolean; keepIdleListed?: string } = {}) {
  const root = tmp(t);
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"), "seed one");
  const log: string[] = [];
  const removed: string[] = [];
  const caches = new SlotCaches({
    root,
    setting: "warn",
    sandboxes: async () => list,
    copy: async (src, dst) => fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true }),
    removeTree: async (d) => {
      removed.push(path.basename(d));
      fs.rmSync(d, { recursive: true, force: true });
    },
    log: (l) => log.push(l),
    stillThere: o.stillThere,
    deadMode: mode,
    keepIdleListed: o.keepIdleListed,
    inUse: o.inUse,
    sizeOf: async () => 3 * 2 ** 30,
  });
  return { root, log, removed, caches };
}

test("w8594: the mode parser and its start line: on by default (w9594), warn and off as said, anything else on", () => {
  assert.equal(deadSlotCacheMode(undefined), "on");
  assert.equal(deadSlotCacheMode(" ON "), "on");
  assert.equal(deadSlotCacheMode("warn"), "warn");
  assert.equal(deadSlotCacheMode("off"), "off");
  assert.equal(deadSlotCacheMode("yes"), "on");
  assert.match(deadSlotCacheModeLine(undefined), /rule on/);
  assert.match(deadSlotCacheModeLine("warn"), /rule warn/);
  assert.match(deadSlotCacheModeLine("yes"), /rule on/);
});

test("w8594 warn: an idle light folder's cache untouched 2 h is logged once with its size and listed, never removed", async (t) => {
  const p = keeper(t, "warn", [{ id: "agent3", idle: true }]);
  const dir = clone(p.root, "agent3");
  age(dir, DEAD_MS + 60_000);
  const l = await p.caches.pruneDead([{ id: "agent3", idle: true }]);
  assert.match(l ?? "", /warn: would remove 1 dead slot cache, 3\.0 GB/);
  assert.match(l ?? "", /deadSlotCacheMode "on" removes them, "off" stops this/);
  assert.ok(fs.existsSync(dir), "warn removes nothing");
  assert.deepEqual(p.caches.deadCaches(), ["agent3"]);
  // the same folder, unchanged: no second line
  assert.equal(await p.caches.pruneDead([{ id: "agent3", idle: true }]), undefined);
  assert.deepEqual(p.caches.deadCaches(), ["agent3"]);
});

test("w8594 on: the dead cache goes (merged back first); a young one, a busy one, a game slot's and a used sandbox's stay", async (t) => {
  let used = new Set(["agent5"]);
  const list: Sb[] = [
    { id: "agent3", idle: true },
    { id: "agent4", idle: true },
    { id: "agent5", idle: true },
    { id: "agent6", idle: false },
    { id: "slot1", idle: true },
  ];
  const p = keeper(t, "on", list, { inUse: (id) => used.has(id) });
  for (const id of ["agent3", "agent5", "agent6", "slot1"]) age(clone(p.root, id), DEAD_MS + 60_000);
  clone(p.root, "agent4"); // written now
  const l = await p.caches.pruneDead(list);
  assert.match(l ?? "", /removed 1 dead slot cache: agent3 \(2 new entries merged back first\)/);
  assert.ok(!fs.existsSync(slotCacheDir(p.root, "agent3")));
  assert.ok(fs.existsSync(path.join(p.root, "cache", "uv", "archive-v0", "agent3-wheel", "file")), "its download went back to the seed");
  for (const id of ["agent4", "agent5", "agent6", "slot1"]) assert.ok(fs.existsSync(slotCacheDir(p.root, id)), `${id} stays`);
  // a worker that ends frees it at a later pass
  used = new Set();
  assert.match((await p.caches.pruneDead(list)) ?? "", /removed 1 dead slot cache: agent5/);
});

test("w8594 on: an inUse that throws keeps the cache; a worker that starts between the list and the rename keeps it", async (t) => {
  const list: Sb[] = [{ id: "agent3", idle: true }];
  let calls = 0;
  const p = keeper(t, "on", list, {
    inUse: () => {
      calls++;
      if (calls === 1) throw new Error("no answer");
      return calls > 2; // free at the list, taken again just before the rename
    },
  });
  age(clone(p.root, "agent3"), DEAD_MS + 60_000);
  assert.equal(await p.caches.pruneDead(list), undefined);
  assert.equal(await p.caches.pruneDead(list), undefined);
  assert.ok(fs.existsSync(slotCacheDir(p.root, "agent3")));
  assert.deepEqual(p.removed, []);
});

test("w8594: a just-gone sandbox's cache (unlisted, not on disk, younger than GONE_MS) is dead; one still on disk is not", async (t) => {
  const p = keeper(t, "on", [], { stillThere: (id) => id === "agent8" });
  age(clone(p.root, "agent7"), DEAD_MS + 60_000);
  age(clone(p.root, "agent8"), DEAD_MS + 60_000);
  const l = await p.caches.pruneDead([{ id: "slot1", idle: true }]);
  assert.match(l ?? "", /agent7 .*the pool no longer lists its light folder/);
  assert.ok(fs.existsSync(slotCacheDir(p.root, "agent8")));
  // older than GONE_MS: pruneGone's, not this rule's
  const q = keeper(t, "warn", []);
  age(clone(q.root, "agent9"), GONE_MS + 60_000);
  assert.equal(await q.caches.pruneDead([{ id: "slot1", idle: true }]), undefined);
});

test("w8594: a game sandbox's cache (slotN) is never judged, listed or not; the folder the clones' lane makes is left alone", async (t) => {
  const p = keeper(t, "on", []);
  age(clone(p.root, "slot2"), DEAD_MS + 60_000);
  age(clone(p.root, "slot3"), DEAD_MS + 60_000);
  assert.equal(await p.caches.pruneDead([{ id: "slot3", idle: true }, { id: "agent1", idle: true }]), undefined);
  assert.ok(fs.existsSync(slotCacheDir(p.root, "slot2")) && fs.existsSync(slotCacheDir(p.root, "slot3")));
  const q = keeper(t, "on", [{ id: "agent3", idle: true }]);
  age(clone(q.root, "agent3"), DEAD_MS + 60_000);
  (q.caches as unknown as { making?: string }).making = "agent3";
  assert.equal(await q.caches.pruneDead([{ id: "agent3", idle: true }]), undefined);
  assert.ok(fs.existsSync(slotCacheDir(q.root, "agent3")));
});

test("w8594: with sharedLock off the gone lane still judges; a failed read of the pool judges nothing dead (ff-leftovers lists nothing from an older pass)", async (t) => {
  let fail = false;
  const root = keeper(t, "warn", []);
  const p = { ...root, caches: new SlotCaches({ root: root.root, setting: "off", sandboxes: async () => { if (fail) throw new Error("no pool"); return [{ id: "agent3", idle: true }]; }, copy: async () => {}, removeTree: async () => {}, log: () => {}, deadMode: "warn", sizeOf: async () => 1 }) };
  const dir = clone(p.root, "agent3");
  age(dir, DEAD_MS + 60_000);
  await p.caches.tick();
  assert.deepEqual(p.caches.deadCaches(), ["agent3"]);
  fail = true;
  await p.caches.tick();
  assert.deepEqual(p.caches.deadCaches(), []);
});

test("w8594 on: a light folder made again under that id between the scan and the rename keeps its folder", async (t) => {
  // the first removal is where the other light folder gets made again (readdir order differs by OS: either may go first)
  const root = keeper(t, "on", []).root;
  let first: string | undefined;
  const removed: string[] = [];
  const caches = new SlotCaches({
    root,
    setting: "off",
    sandboxes: async () => [],
    copy: async () => {},
    removeTree: async (d) => {
      removed.push(d);
      first ??= path.basename(d);
      fs.rmSync(d, { recursive: true, force: true });
    },
    log: () => {},
    stillThere: () => first !== undefined,
    deadMode: "on",
  });
  age(clone(root, "agent7"), DEAD_MS + 60_000);
  age(clone(root, "agent8"), DEAD_MS + 60_000);
  await caches.pruneDead([{ id: "slot1", idle: true }]);
  assert.equal(removed.length, 1, String(removed));
  assert.equal([slotCacheDir(root, "agent7"), slotCacheDir(root, "agent8")].filter((d) => fs.existsSync(d)).length, 1, "the one made again before its turn stays");
});

test("w8594 warn and off: the clones' pass still refreshes an idle light folder's cache", async (t) => {
  for (const mode of ["warn", "off"] as const) {
    const list: Sb[] = [{ id: "agent3", idle: true }];
    const p = keeper(t, mode, list);
    clone(p.root, "agent3"); // its marker says made long ago
    for (let i = 0; i < 3; i++) await p.caches.tick();
    assert.ok(p.log.some((l) => /agent3: made again from the shared seed/.test(l)), `${mode}: ${p.log.join(" | ")}`);
  }
});

test("w8594 off (the way back) and unset deps: nothing judged, nothing listed, nothing removed", async (t) => {
  for (const mode of ["off", undefined] as const) {
    const p = keeper(t, mode, [{ id: "agent3", idle: true }]);
    age(clone(p.root, "agent3"), DEAD_MS + 60_000);
    assert.equal(await p.caches.pruneDead([{ id: "agent3", idle: true }]), undefined);
    assert.deepEqual(p.caches.deadCaches(), []);
    assert.ok(fs.existsSync(slotCacheDir(p.root, "agent3")));
  }
});

test("w8594 on: a linked slot cache is never judged", async (t) => {
  const p = keeper(t, "on", [{ id: "agent3", idle: true }]);
  const real = path.join(p.root, "elsewhere");
  put(path.join(real, "file"));
  age(real, DEAD_MS + 60_000);
  fs.mkdirSync(path.join(p.root, "cache", "slots"), { recursive: true });
  fs.symlinkSync(real, slotCacheDir(p.root, "agent3"), "junction");
  assert.equal(await p.caches.pruneDead([{ id: "agent3", idle: true }]), undefined);
  assert.ok(fs.existsSync(path.join(real, "file")));
});

test("w8594 on: the tick removes it and the clones' pass does not clone it again; ensure() at an agent's start does", async (t) => {
  const list: Sb[] = [{ id: "agent3", idle: true }];
  const p = keeper(t, "on", list);
  const dir = slotCacheDir(p.root, "agent3");
  for (let i = 0; i < 3; i++) await p.caches.tick();
  assert.ok(!fs.existsSync(dir), "an idle light folder with no cache gets none from the pass under on");
  clone(p.root, "agent3");
  for (let i = 0; i < 3; i++) await p.caches.tick();
  assert.ok(fs.existsSync(dir), "one with a cache keeps it until it is dead");
  age(dir, DEAD_MS + 60_000);
  await p.caches.tick();
  assert.ok(!fs.existsSync(dir), "the tick's gone lane removed it");
  for (let i = 0; i < 3; i++) await p.caches.tick();
  assert.ok(!fs.existsSync(dir), "not cloned again only to be removed DEAD_MS later");
  await p.caches.ensure("agent3");
  assert.ok(fs.existsSync(path.join(dir, MARKER)), "an agent's start clones it");
});

test("w8594 ff-leftovers: a dead slot cache the daemon named is a KEEP row that says the daemon removes it, never a worker's DELETE", (t) => {
  const root = tmp(t);
  const now = Date.now();
  const facts = { at: new Date(now).toISOString(), connected: true, owners: {}, root, sandboxes: [], live: [], resumable: [], open: [], closed: [], deadSlotCaches: ["agent3", "agent4"] } as unknown as CleanupFacts;
  age(clone(root, "agent3"), DEAD_MS + 60_000);
  clone(root, "agent4"); // an agent started there since the facts were written
  age(clone(root, "agent5"), DEAD_MS + 60_000);
  const dead = judgePath(slotCacheDir(root, "agent3"), facts, now);
  assert.equal(dead.kind, "slot-cache");
  assert.equal(dead.verdict, "keep", "under warn a worker's delete would enforce the rule (review w8594 1)");
  assert.match(dead.why, /dead slot cache of agent3.*would remove it under daemon\.json deadSlotCacheMode "on"/);
  const on = judgePath(slotCacheDir(root, "agent3"), { ...facts, deadSlotCacheMode: "on" } as CleanupFacts, now);
  assert.equal(on.verdict, "keep");
  assert.match(on.why, /the daemon removes it at its next slot-cache tick/);
  const young = judgePath(slotCacheDir(root, "agent4"), facts, now);
  assert.equal(young.verdict, "keep");
  assert.match(young.why, /within the 2 h/);
  assert.equal(judgePath(slotCacheDir(root, "agent5"), facts, now).verdict, "keep");
  assert.equal(judgePath(path.join(root, "cache", "slots", "agent3", "uv"), facts, now).verdict, "keep", "only the slot's folder itself");
  const noRule = { ...facts, deadSlotCaches: undefined } as CleanupFacts;
  assert.equal(judgePath(slotCacheDir(root, "agent3"), noRule, now).verdict, "keep", "a daemon with the rule off lists nothing");
});

test("w8623 on with keepIdleListed (sharedLock on): an idle listed folder's cache stays, said once; a gone folder's cache goes", async (t) => {
  const list: Sb[] = [{ id: "agent3", idle: true }];
  const p = keeper(t, "on", list, { keepIdleListed: "sharedLock on: a resumed worker would start cold", stillThere: () => false });
  age(clone(p.root, "agent3"), DEAD_MS + 60_000);
  age(clone(p.root, "agent7"), DEAD_MS + 60_000);
  const l = await p.caches.pruneDead(list);
  assert.match(l ?? "", /removed 1 dead slot cache: agent7/);
  assert.ok(fs.existsSync(slotCacheDir(p.root, "agent3")), "the idle listed folder's cache stays");
  assert.ok(!fs.existsSync(slotCacheDir(p.root, "agent7")), "the gone folder's cache goes");
  assert.ok(p.log.some((x) => /on, kept warn-only: 1 idle light folder cache: agent3 .*a resumed worker would start cold \(w8623\)/.test(x)), p.log.join("\n"));
  assert.deepEqual(p.caches.deadCaches(), [], "a kept cache is not listed as one the daemon removes");
  assert.ok(!/GB/.test(p.log.find((x) => /kept warn-only/.test(x)) ?? ""), "the kept line is not sized inside the lane");
  const again = await p.caches.pruneDead(list);
  assert.equal(again, undefined, "said once while unchanged");
  assert.ok(fs.existsSync(slotCacheDir(p.root, "agent3")));
});
