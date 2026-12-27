import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { DEAD_MS, MARKER, SLOT_CACHE_TOOLS, SlotCaches, idleSlotCacheFloor, idleSlotCacheFloorMode, mergeBack, sharesBlocks, hasBlockClone, slotCacheDir, slotCacheTools, type IdleSlotCacheFloorMode } from "./slotCaches.ts";

/**
 * w10379: under the shared lock "on" the caches of idle light folders stayed for good (biscuit: 57 GB of full copies at 30 GB
 * free, 2026-12-23). Under the FFU floor a clean-up pass takes them, the longest untouched first, until the floor is met, and a
 * worker that starts in such a folder gets its clones first, on a short disk too.
 */

const GB = 2 ** 30;
type Sb = { id: string; idle: boolean };
const put = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
function age(p: string, ms: number) {
  const when = new Date(Date.now() - ms);
  if (fs.statSync(p).isDirectory()) for (const e of fs.readdirSync(p)) age(path.join(p, e), ms);
  fs.utimesSync(p, when, when);
}

function keeper(t: TestContext, mode: IdleSlotCacheFloorMode | undefined, o: { free?: number; list?: Sb[]; inUse?: (id: string) => boolean; gain?: number; realProbe?: boolean; low?: string; tooFull?: (copies: boolean) => string | undefined; blockClone?: boolean; onRemove?: () => void } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w10379-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"), "seed one");
  const log: string[] = [];
  const state = { free: (o.free ?? 20) * GB, low: o.low, copies: 0 };
  const list = o.list ?? [];
  const caches = new SlotCaches({
    root,
    setting: "on",
    sandboxes: async () => list,
    copy: async (src, dst) => {
      state.copies++;
      fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
    },
    // every clone holds 6 GB
    removeTree: async (d) => {
      fs.rmSync(d, { recursive: true, force: true });
      state.free += (o.gain ?? 6) * GB;
      o.onRemove?.();
    },
    log: (l) => log.push(l),
    deadMode: "on",
    keepIdleListed: "kept",
    inUse: o.inUse,
    lowDisk: () => state.low,
    ...(o.realProbe ? {} : { blockClone: () => o.blockClone ?? false }),
    idleFloorMode: mode,
    tooFull: o.tooFull,
    settleMs: 0,
  });
  /** A whole clone, untouched for `hours`. */
  const clone = (id: string, hours: number) => {
    const dir = slotCacheDir(root, id);
    const tools = slotCacheTools().map((x) => x.dir);
    for (const x of tools) fs.mkdirSync(path.join(dir, x), { recursive: true });
    put(path.join(dir, "uv", "archive-v0", `${id}-wheel`, "file"), id);
    put(path.join(dir, MARKER), JSON.stringify({ v: 1, made: Date.now(), tools }));
    age(dir, hours * 3600_000);
    return dir;
  };
  const trim = () => caches.trimIdle({ floorBytes: 30 * GB, free: async () => state.free });
  return { root, log, state, caches, clone, trim, there: (id: string) => fs.existsSync(slotCacheDir(root, id)) };
}
const idle = (...ids: string[]): Sb[] => ids.map((id) => ({ id, idle: true }));

test("w10379: the mode is warn unless daemon.json says on or off, and a mistyped value never deletes", () => {
  assert.equal(idleSlotCacheFloorMode(undefined), "warn");
  assert.equal(idleSlotCacheFloorMode(" ON "), "on");
  assert.equal(idleSlotCacheFloorMode("off"), "off");
  assert.equal(idleSlotCacheFloorMode("yes"), "warn");
});

test("w10379: the mode applies only where a start waits for its clones, and never does more than ffuFloorMode", () => {
  const base = { asked: "on", floorMode: "on", deadMode: "on", lockOn: true, hosted: true } as const;
  assert.equal(idleSlotCacheFloor(base).mode, "on");
  assert.match(idleSlotCacheFloor(base).line, /: on \(daemon\.json idleSlotCacheFloorMode\) \(w10379\)$/);
  assert.match(idleSlotCacheFloor({ ...base, asked: undefined }).line, /: warn \(the default\)/);
  assert.equal(idleSlotCacheFloor({ ...base, floorMode: "warn" }).mode, "warn");
  for (const less of [{ floorMode: "off" }, { deadMode: "warn" }, { lockOn: false }, { hosted: false }] as const) {
    const r = idleSlotCacheFloor({ ...base, ...less });
    assert.equal(r.mode, "off", JSON.stringify(less));
    assert.match(r.line, /: off \(daemon\.json idleSlotCacheFloorMode: on; /);
  }
});

test("w10379 on: under the floor the longest untouched idle caches go, only until it is met, and nothing is merged into the seed", async (t) => {
  const p = keeper(t, "on", { free: 20, list: idle("agent1", "agent2", "agent3") });
  p.clone("agent1", 5);
  p.clone("agent2", 40);
  p.clone("agent3", 18);
  const l = await p.trim();
  assert.deepEqual(["agent1", "agent2", "agent3"].map(p.there), [true, false, false]);
  assert.match(l ?? "", /20\.0 GB free, under the 30\.0 GB.*removed 2 of 3.*agent2 \(untouched 40\.0 h, free space \+6\.0 GB\), agent3 .*now 32\.0 GB free/);
  assert.deepEqual(fs.readdirSync(path.join(p.root, "cache", "uv", "archive-v0")), ["seed1"]);
  assert.deepEqual(fs.readdirSync(path.join(p.root, "cache", "slots")), ["agent1"], "no renamed leftover");
});

test("w10379 on: nothing goes at the floor, or while the free space cannot be read", async (t) => {
  const p = keeper(t, "on", { free: 30, list: idle("agent1") });
  p.clone("agent1", 40);
  assert.equal(await p.trim(), undefined);
  assert.equal(await p.caches.trimIdle({ floorBytes: 30 * GB, free: async () => undefined }), undefined);
  assert.ok(p.there("agent1"));
});

test("w10379 on: a running, an awaited, a just used, a game slot's and an unlisted folder's cache stay", async (t) => {
  const list = [...idle("agent1", "agent2", "agent3", "slot1"), { id: "agent4", idle: false }];
  const p = keeper(t, "on", { free: 1, list, inUse: (id) => id === "agent2" });
  p.clone("agent1", 40);
  for (const id of ["agent2", "agent4", "slot1", "agent9"]) p.clone(id, 40);
  p.clone("agent3", DEAD_MS / 3600_000 - 0.5);
  await p.trim();
  assert.ok(!p.there("agent1"));
  for (const id of ["agent2", "agent3", "agent4", "slot1", "agent9"]) assert.ok(p.there(id), `${id} stays`);
});

test("w10379 on: a worker that starts in a folder while another's cache is removed keeps its own", async (t) => {
  const used = new Set<string>();
  const p = keeper(t, "on", { free: 1, list: idle("agent1", "agent2"), inUse: (id) => used.has(id), onRemove: () => used.add("agent2") });
  p.clone("agent1", 40);
  p.clone("agent2", 30);
  await p.trim();
  assert.deepEqual([p.there("agent1"), p.there("agent2")], [false, true]);
});

test("w10379 warn: named once in the order they would go, nothing removed; off: nothing said", async (t) => {
  const p = keeper(t, "warn", { list: idle("agent1", "agent2") });
  p.clone("agent1", 5);
  p.clone("agent2", 40);
  assert.match((await p.trim()) ?? "", /warn-only, would remove .*agent2 \(untouched 40\.0 h\), agent1 \(untouched 5\.0 h\)/);
  assert.equal(await p.trim(), undefined, "said once");
  assert.ok(p.there("agent1") && p.there("agent2"));
  const q = keeper(t, "off", { list: idle("agent1") });
  q.clone("agent1", 40);
  assert.equal(await q.trim(), undefined);
  assert.ok(q.there("agent1"));
});

test("w10379: a worker starting where the cache was taken gets its clones on a short disk, never on a full one", async (t) => {
  let full: string | undefined = "the pool's disk is at critical";
  const p = keeper(t, "on", { list: idle("agent1"), low: "the pool's disk is at warn", tooFull: (copies) => (copies ? full : "not asked as a copying disk") });
  p.clone("agent1", 40);
  await p.trim();
  assert.ok(!p.there("agent1"));
  assert.match((await p.caches.ensureStart("agent1", 5_000)) ?? "", /not cloned, the disk is short of space \(the pool's disk is at critical\)/);
  assert.equal(p.state.copies, 0);
  full = undefined;
  await p.caches.ensureStart("agent1", 5_000);
  assert.ok(fs.existsSync(path.join(slotCacheDir(p.root, "agent1"), "uv", "archive-v0", "seed1", "file")));
  const made = p.state.copies;
  assert.ok(made > 0);
  assert.equal(await p.caches.ensureStart("agent1", 5_000), undefined, "nothing lacks: no second clone");
  assert.equal(p.state.copies, made);
});

test("w10379: a start keeps the caches already in the folder, and off starts as before", async (t) => {
  const p = keeper(t, "warn", { list: idle("agent1") });
  const own = path.join(slotCacheDir(p.root, "agent1"), "uv", "own");
  put(own, "the worker's");
  await p.caches.ensureStart("agent1", 5_000);
  assert.equal(fs.readFileSync(own, "utf8"), "the worker's");
  assert.ok(fs.existsSync(path.join(slotCacheDir(p.root, "agent1"), MARKER)));
  const q = keeper(t, "off", { list: idle("agent1") });
  assert.equal(await q.caches.ensureStart("agent1", 5_000), undefined);
  assert.ok(!q.there("agent1"));
  const low = keeper(t, "off", { list: idle("agent1"), low: "short" });
  assert.match((await low.caches.ensure("agent1", 5_000)) ?? "", /not cloned/);
});

test("w10379: the clones' lane makes no idle folder's trimmed cache again under on, and does under warn", async (t) => {
  for (const [mode, made] of [["on", false], ["warn", true]] as const) {
    const p = keeper(t, mode, { free: 50, list: idle("agent1") });
    await p.caches.tick();
    assert.equal(p.there("agent1"), made, mode);
  }
});

test("w10379: a disk with block clones is left alone, on or warn: its caches share their blocks with the seed", async (t) => {
  for (const mode of ["on", "warn"] as const) {
    const k = keeper(t, mode, { free: 10, list: idle("agent1"), blockClone: true });
    k.clone("agent1", 60);
    assert.equal(await k.trim(), undefined);
    assert.ok(k.there("agent1"));
    assert.deepEqual(k.log, []);
  }
});

test("w10379: Windows and macOS are never probed (libuv cannot clone there) and count as disks that share blocks", { skip: process.platform === "linux" }, async (t) => {
  const p = keeper(t, "on", { free: 10, list: idle("agent1"), realProbe: true });
  p.clone("agent1", 60);
  assert.equal(await p.trim(), undefined);
  assert.ok(p.there("agent1"));
});

test("w10379: what each system's disk counts as, and the probe leaves nothing behind", (t) => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w10379-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  assert.equal(sharesBlocks(d, "win32"), true);
  assert.equal(sharesBlocks(d, "darwin"), true);
  assert.equal(sharesBlocks(d, "linux"), hasBlockClone(d));
  assert.deepEqual(fs.readdirSync(d), []);
});

test("w10379 on: two removals in a row that free next to nothing end the trimming for a day", async (t) => {
  const p = keeper(t, "on", { free: 10, gain: 0.05, list: idle("agent1", "agent2", "agent3", "agent4") });
  for (const [i, id] of ["agent1", "agent2", "agent3", "agent4"].entries()) p.clone(id, 60 - i);
  assert.match((await p.trim()) ?? "", /removed 2 of 4 .*freed next to nothing, so no more go for 24 h/);
  assert.equal(await p.trim(), undefined);
  assert.deepEqual(["agent1", "agent2", "agent3", "agent4"].map(p.there), [false, false, true, true]);
});

test("w10379: only a start is let through on a short disk; a cache folder made for no worker waits", async (t) => {
  const p = keeper(t, "on", { list: idle("agent1"), low: "the pool's disk is at warn" });
  assert.match((await p.caches.ensure("agent1", 5_000)) ?? "", /not cloned, the disk is short of space/);
  await p.caches.ensureStart("agent1", 5_000);
  assert.ok(p.there("agent1"));
});

const uvRule = SLOT_CACHE_TOOLS.find((x) => x.dir === "uv")!.merge!;
/** A slot's uv cache as uv leaves it on Windows: the wheel under a random id, and a pointer file that names it. */
function wheel(uv: string, name: string, id: string) {
  put(path.join(uv, "archive-v0", id, `${name}.py`), `${name} unpacked as ${id}`);
  put(path.join(uv, "wheels-v8", "pypi", name, "1.0-py3-none-any"), `archive-v0/${id}`);
}
const copyTree = async (src: string, dst: string) => {
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
};

test("w10379: two slots' copies of one wheel, each under its own random id, leave one in the seed, with its pointer", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w10379-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seed = path.join(root, "cache", "uv");
  fs.mkdirSync(seed, { recursive: true });
  const [a, b] = ["agent1", "agent2"].map((id) => path.join(root, "cache", "slots", id, "uv")) as [string, string];
  wheel(a, "opencv", "aaa-1");
  wheel(b, "opencv", "bbb_2");
  wheel(b, "numpy", "ccc3");
  put(path.join(b, "archive-v0", "orphan", "f")); // no pointer names it
  const now = Date.now() + 3600_000;
  await mergeBack(a, seed, uvRule, copyTree, now);
  await mergeBack(b, seed, uvRule, copyTree, now);
  assert.deepEqual(fs.readdirSync(path.join(seed, "archive-v0")).sort(), ["aaa-1", "ccc3"]);
  assert.equal(fs.readFileSync(path.join(seed, "wheels-v8", "pypi", "opencv", "1.0-py3-none-any"), "utf8"), "archive-v0/aaa-1");
  assert.equal(fs.readFileSync(path.join(seed, "wheels-v8", "pypi", "numpy", "1.0-py3-none-any"), "utf8"), "archive-v0/ccc3");
});

test("w10379: a pointer goes back only with the archive it names, and one that leads elsewhere brings nothing", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w10379-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seed = path.join(root, "cache", "uv");
  fs.mkdirSync(seed, { recursive: true });
  const uv = path.join(root, "cache", "slots", "agent1", "uv");
  wheel(uv, "broken", "ddd4");
  const now = Date.now() + 3600_000;
  const failing = async (src: string, dst: string) => {
    if (src.includes("ddd4")) throw new Error("copy failed");
    await copyTree(src, dst);
  };
  assert.equal(await mergeBack(uv, seed, uvRule, failing, now), 0);
  assert.ok(!fs.existsSync(path.join(seed, "wheels-v8", "pypi", "broken", "1.0-py3-none-any")), "no pointer to an archive that is not there");
  assert.equal(await mergeBack(uv, seed, uvRule, copyTree, now), 2, "the next pass brings both");
  put(path.join(uv, "archive-v0", "eee5", "f"));
  put(path.join(uv, "wheels-v8", "pypi", "odd", "1"), "archive-v0/../eee5");
  put(path.join(uv, "wheels-v8", "pypi", "long", "1"), `archive-v0/eee5${" ".repeat(400)}`);
  await mergeBack(uv, seed, uvRule, copyTree, now);
  assert.ok(!fs.existsSync(path.join(seed, "archive-v0", "eee5")));
});

test("w10379: a download record goes back only when the seed has the archive its pointer names", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w10379-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const seed = path.join(root, "cache", "uv");
  const uv = path.join(root, "cache", "slots", "agent1", "uv");
  wheel(seed, "opencv", "aaa1");
  wheel(uv, "opencv", "bbb2");
  wheel(uv, "numpy", "ccc3");
  for (const n of ["opencv", "numpy"]) put(path.join(uv, "wheels-v8", "pypi", n, "1.0-py3-none-any.http"), "record");
  await mergeBack(uv, seed, uvRule, copyTree, Date.now() + 3600_000);
  const has = (n: string) => fs.existsSync(path.join(seed, "wheels-v8", "pypi", n, "1.0-py3-none-any.http"));
  assert.deepEqual([has("opencv"), has("numpy")], [false, true]);
});

test("w10379: ticks that find the uv seed still being made ready ask once and queue nothing", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w10379-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"));
  let asked = 0;
  const log: string[] = [];
  const caches = new SlotCaches({
    root,
    setting: "on",
    sandboxes: async () => [{ id: "slot1", idle: true }],
    copy: copyTree,
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    log: (l) => log.push(l),
    seedReady: () => (asked++, new Promise(() => {})),
    seedReadyMs: 200,
  });
  await Promise.all([caches.tick(), caches.tick(), caches.tick()]);
  assert.equal(asked, 1);
  assert.ok(fs.existsSync(slotCacheDir(root, "slot1")), "cloned all the same");
  assert.equal(log.filter((l) => /could not be made ready/.test(l)).length, 1);
});

test("w10379: the uv seed is made ready before the clones' lane is taken, then pruned inside it without waiting for it", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w10379-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"));
  const did: string[] = [];
  let made = false;
  // as the daemon does: a prune of a seed this process has not made anew first makes it anew in the lanes
  const makeAnew = async () => {
    if (!made) await caches.exclusive("making the uv seed anew", 2000, async () => void (made = true));
    return made;
  };
  const caches: SlotCaches = new SlotCaches({
    root,
    setting: "on",
    sandboxes: async () => idle("agent1", "agent2"),
    copy: copyTree,
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    log: () => {},
    seedReady: async () => (did.push("ready"), makeAnew()),
    pruneSeedUv: async () => {
      did.push((await makeAnew().catch((e: Error) => e.message)) === true ? "pruned" : "refused");
      return 0;
    },
  });
  await Promise.all([caches.ensure("agent1", 5000), caches.tick()]);
  await caches.tick();
  assert.ok(did.includes("pruned"), did.join());
  assert.ok(!did.includes("refused"), did.join());
  assert.equal(did[0], "ready");
});

test("w10379: a seed that cannot be made ready is cloned without a prune, and a start waits no longer than it may", async (t) => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w10379-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  put(path.join(root, "cache", "uv", "archive-v0", "seed1", "file"));
  let pruned = 0;
  const caches = new SlotCaches({
    root,
    setting: "on",
    sandboxes: async () => idle("agent1"),
    copy: copyTree,
    removeTree: async (d) => fs.rmSync(d, { recursive: true, force: true }),
    log: () => {},
    seedReady: () => new Promise(() => {}),
    pruneSeedUv: async () => ++pruned,
  });
  const t0 = Date.now();
  await caches.ensure("agent1", 300);
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(pruned, 0);
  assert.ok(fs.existsSync(path.join(slotCacheDir(root, "agent1"), "uv", "archive-v0", "seed1", "file")), "cloned all the same");
});
