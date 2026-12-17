import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  MARKER,
  SEED_UV_FRESH_MS,
  SlotCaches,
  hasBlockClone,
  linkedCopy,
  missingSlotCaches,
  readMarker,
  sharedLockBlockers,
  slotCacheDir,
  type SharedLockSetting,
  type SlotCachesDeps,
} from "./slotCaches.ts";
import { UvCachePruner } from "./sharedCaches.ts";
import { workerCopier, type WorkerCopy } from "./workerCopy.ts";

/**
 * w9062: per-slot cache clones on a disk with no block clone (biscuit's ext4: 15 light folders' full copies reached 86 GB).
 * The seeds' content-addressed entries are hard-linked, the uv seed is pruned before it is cloned, no clone is made while
 * the disk is short of space, and an idle light folder gets none under "warn" until ensure. A disk with no block clone is
 * stood in by `blockClone: () => false`; the copy honours `hardLink` with fs.linkSync, as `cp -al` does.
 */

function tmp(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "w9062-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const put = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const removeTree = async (dir: string) => fs.rmSync(dir, { recursive: true, force: true });
const seedDir = (root: string, ...p: string[]) => path.join(root, "cache", ...p);
const ino = (p: string) => fs.statSync(p).ino;

/** cp -a, or cp -al with hardLink: every file a hard link to the source's, folders made anew. */
function linkTree(src: string, dst: string) {
  if (fs.lstatSync(src).isDirectory()) {
    fs.mkdirSync(dst);
    for (const e of fs.readdirSync(src)) linkTree(path.join(src, e), path.join(dst, e));
  } else fs.linkSync(src, dst);
}
const fakeCopy = (calls?: { src: string; hardLink: boolean }[], refuseLink?: RegExp): WorkerCopy =>
  async (src, dst, o) => {
    calls?.push({ src, hardLink: !!o.hardLink });
    if (o.hardLink) {
      if (refuseLink?.test(src)) {
        fs.mkdirSync(dst);
        throw new Error("cp: cannot create hard link: Invalid cross-device link");
      }
      linkTree(src, dst);
    } else fs.cpSync(src, dst, { recursive: true });
  };

/** A seed like biscuit's, small: uv's archive and the rest, npm's cacache, a Playwright revision. */
function seeds(root: string) {
  put(seedDir(root, "uv", "archive-v0", "a1", "pkg", "__init__.py"), "wheel one");
  put(seedDir(root, "uv", "archive-v0", "a2", "pkg", "big.so"), "y".repeat(10_000));
  put(seedDir(root, "uv", "wheels-v5", "pypi", "pkg", "ptr.msgpack"), "ptr");
  put(seedDir(root, "uv", "simple-v16", "pypi", "pkg.rkyv"), "index");
  put(seedDir(root, "npm", "_cacache", "content-v2", "sha512", "ab", "cd", "blob"), "z".repeat(5_000));
  put(seedDir(root, "npm", "_cacache", "index-v5", "ab", "cd", "bucket"), "appended in place");
  put(seedDir(root, "ms-playwright", "chromium-1140", "chrome"), "c".repeat(8_000));
  put(seedDir(root, "ms-playwright", "chromium-1140", "INSTALLATION_COMPLETE"), "");
  put(seedDir(root, "ms-playwright", ".links", "abc"), "/some/project");
  put(seedDir(root, "cargo", "registry", "cache", "idx", "serde-1.0.crate"), "crate");
}

function keeper(
  t: TestContext,
  sandboxes: { id: string; idle: boolean }[],
  o: Partial<SlotCachesDeps> & { setting?: SharedLockSetting } = {},
) {
  const root = o.root ?? tmp(t);
  if (!o.root) seeds(root);
  const log: string[] = [];
  const clock = { t: Date.now() };
  const caches = new SlotCaches({
    sandboxes: async () => sandboxes,
    copy: fakeCopy(),
    removeTree,
    now: () => clock.t,
    hardLinks: true,
    blockClone: () => false,
    ...o,
    root,
    setting: o.setting ?? "warn",
    log: (l) => log.push(l),
  });
  return { root, log, clock, caches };
}

/** The bytes the files under `dirs` take on disk once each inode is counted once (what hard links save). */
function uniqueBytes(dirs: string[]): number {
  const seen = new Set<string>();
  let n = 0;
  const walk = (p: string) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
    else if (!seen.has(`${st.dev}:${st.ino}`)) {
      seen.add(`${st.dev}:${st.ino}`);
      n += st.size;
    }
  };
  for (const d of dirs) if (fs.existsSync(d)) walk(d);
  return n;
}

// ---------------------------------------------------------------- linkedCopy

test("linkedCopy hard-links only what the rule names and copies the rest", async (t) => {
  const root = tmp(t);
  seeds(root);
  const calls: { src: string; hardLink: boolean }[] = [];
  const out = path.join(root, "out");
  fs.mkdirSync(out);
  const uv = await linkedCopy(seedDir(root, "uv"), path.join(out, "uv"), [[/^archive-v\d+$/]], fakeCopy(calls), removeTree);
  assert.deepEqual(uv, { linked: 1, fellBack: [] });
  assert.equal(ino(path.join(out, "uv", "archive-v0", "a2", "pkg", "big.so")), ino(seedDir(root, "uv", "archive-v0", "a2", "pkg", "big.so")));
  assert.notEqual(ino(path.join(out, "uv", "wheels-v5", "pypi", "pkg", "ptr.msgpack")), ino(seedDir(root, "uv", "wheels-v5", "pypi", "pkg", "ptr.msgpack")), "the pointers uv rewrites are copied");
  assert.notEqual(ino(path.join(out, "uv", "simple-v16", "pypi", "pkg.rkyv")), ino(seedDir(root, "uv", "simple-v16", "pypi", "pkg.rkyv")));

  const npm = await linkedCopy(seedDir(root, "npm"), path.join(out, "npm"), [[/^_cacache$/, /^content-v\d+$/]], fakeCopy(calls), removeTree);
  assert.equal(npm.linked, 1);
  assert.equal(ino(path.join(out, "npm", "_cacache", "content-v2", "sha512", "ab", "cd", "blob")), ino(seedDir(root, "npm", "_cacache", "content-v2", "sha512", "ab", "cd", "blob")));
  assert.notEqual(ino(path.join(out, "npm", "_cacache", "index-v5", "ab", "cd", "bucket")), ino(seedDir(root, "npm", "_cacache", "index-v5", "ab", "cd", "bucket")), "cacache appends to its index in place: never linked");
  // an in-place write to the copied part reaches no other slot nor the seed
  fs.appendFileSync(path.join(out, "npm", "_cacache", "index-v5", "ab", "cd", "bucket"), " more");
  assert.equal(fs.readFileSync(seedDir(root, "npm", "_cacache", "index-v5", "ab", "cd", "bucket"), "utf8"), "appended in place");
  assert.deepEqual(calls.filter((c) => c.hardLink).map((c) => path.relative(seedDir(root), c.src)), [path.join("uv", "archive-v0"), path.join("npm", "_cacache", "content-v2")]);
});

test("linkedCopy: a link the copy refuses (another disk, the fence) is copied instead and named", async (t) => {
  const root = tmp(t);
  seeds(root);
  const out = path.join(root, "out", "uv");
  fs.mkdirSync(path.dirname(out));
  const r = await linkedCopy(seedDir(root, "uv"), out, [[/^archive-v\d+$/]], fakeCopy(undefined, /archive-v0$/), removeTree);
  assert.equal(r.linked, 0);
  assert.equal(r.fellBack.length, 1);
  assert.match(r.fellBack[0]!, /^archive-v0 \(cp: cannot create hard link/);
  assert.equal(fs.readFileSync(path.join(out, "archive-v0", "a1", "pkg", "__init__.py"), "utf8"), "wheel one");
  assert.notEqual(ino(path.join(out, "archive-v0", "a1", "pkg", "__init__.py")), ino(seedDir(root, "uv", "archive-v0", "a1", "pkg", "__init__.py")));
});

test("linkedCopy keeps a link in the seed a link and never walks into it", async (t) => {
  const root = tmp(t);
  seeds(root);
  const elsewhere = path.join(root, "elsewhere");
  put(path.join(elsewhere, "secret"), "s");
  fs.symlinkSync(elsewhere, seedDir(root, "uv", "archive-v1"));
  const calls: { src: string; hardLink: boolean }[] = [];
  const copy: WorkerCopy = async (src, dst, o) => {
    calls.push({ src, hardLink: !!o.hardLink });
    if (fs.lstatSync(src).isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst);
    else if (o.hardLink) linkTree(src, dst);
    else fs.cpSync(src, dst, { recursive: true });
  };
  await linkedCopy(seedDir(root, "uv"), path.join(root, "out"), [[/^archive-v\d+$/]], copy, removeTree);
  assert.ok(fs.lstatSync(path.join(root, "out", "archive-v1")).isSymbolicLink());
  assert.equal(calls.find((c) => c.src.endsWith("archive-v1"))?.hardLink, false, "a link matching the rule is copied as a link, not hard-linked");
});

// ---------------------------------------------------------------- clones on a disk with no block clone

test("a clone on a disk with no block clone hard-links uv, npm and Playwright entries; the marker and line say so", async (t) => {
  const p = keeper(t, [{ id: "slot1", idle: true }]);
  const line = (await p.caches.tick())!;
  const dir = slotCacheDir(p.root, "slot1");
  const m = readMarker(dir)!;
  assert.deepEqual(m.linked, ["uv", "npm", "ms-playwright", "cargo"]);
  assert.equal(ino(path.join(dir, "ms-playwright", "chromium-1140", "chrome")), ino(seedDir(p.root, "ms-playwright", "chromium-1140", "chrome")));
  assert.notEqual(ino(path.join(dir, "ms-playwright", ".links", "abc")), ino(seedDir(p.root, "ms-playwright", ".links", "abc")));
  assert.equal(ino(path.join(dir, "cargo", "registry", "cache", "idx", "serde-1.0.crate")), ino(seedDir(p.root, "cargo", "registry", "cache", "idx", "serde-1.0.crate")), "cargo registry/cache is hard-linked on ext4 (w9544)");
  assert.match(line, /hard-linked the seed's content-addressed entries of uv, npm, ms-playwright, cargo \(no block clones on this disk, w9062\)/);
  assert.deepEqual(missingSlotCaches(p.root, "slot1"), [], "a linked clone is a whole clone under warn");
});

test("N clones on a disk with no block clone cost well under N x the seed (the done line of w9062)", async (t) => {
  const ids = ["agent1", "agent2", "agent3", "agent4", "agent5", "agent6"];
  // busy: an idle light folder waits for ensure under warn
  const p = keeper(t, ids.map((id) => ({ id, idle: false })));
  for (const _ of ids) await p.caches.tick();
  const slots = ids.map((id) => slotCacheDir(p.root, id));
  assert.ok(slots.every((d) => readMarker(d)), "every folder has its clones");
  const seed = uniqueBytes([seedDir(p.root, "uv"), seedDir(p.root, "npm"), seedDir(p.root, "ms-playwright"), seedDir(p.root, "cargo")]);
  const withSeed = uniqueBytes([seedDir(p.root), ...slots]);
  const clones = withSeed - seed;
  assert.ok(clones < 0.1 * ids.length * seed, `six clones add ${clones} bytes to a ${seed}-byte seed`);

  // the same six as full copies (a disk with block clones would clone; a copy is what ext4 got before)
  const q = keeper(t, ids.map((id) => ({ id, idle: false })), { hardLinks: false });
  for (const _ of ids) await q.caches.tick();
  const full = uniqueBytes([seedDir(q.root), ...ids.map((id) => slotCacheDir(q.root, id))]) - seed;
  assert.ok(full >= ids.length * seed * 0.99, `full copies add ${full} bytes`);
});

test("a disk that makes block clones or hardLinks unset: every clone is a copy; sharedLock on with hardLinks still links on ext4 (w9544)", async (t) => {
  for (const o of [{ blockClone: () => true }, { hardLinks: false }]) {
    const p = keeper(t, [{ id: "slot1", idle: true }], o);
    const line = (await p.caches.tick())!;
    const dir = slotCacheDir(p.root, "slot1");
    assert.equal(readMarker(dir)!.linked, undefined, JSON.stringify(o));
    assert.notEqual(ino(path.join(dir, "uv", "archive-v0", "a1", "pkg", "__init__.py")), ino(seedDir(p.root, "uv", "archive-v0", "a1", "pkg", "__init__.py")));
    assert.doesNotMatch(line, /hard-linked/);
  }
  // w9544: under sharedLock "on" with hardLinks enabled on ext4, content-addressed entries are hard-linked
  const onLinked = keeper(t, [{ id: "slot1", idle: true }], { setting: "on", hardLinks: true });
  await onLinked.caches.tick();
  const onDir = slotCacheDir(onLinked.root, "slot1");
  assert.ok(readMarker(onDir)!.linked?.includes("uv"));
  assert.equal(ino(path.join(onDir, "uv", "archive-v0", "a1", "pkg", "__init__.py")), ino(seedDir(onLinked.root, "uv", "archive-v0", "a1", "pkg", "__init__.py")));
  assert.deepEqual(sharedLockBlockers(onLinked.root, ["slot1"], process.platform, true), []);
});

test("under on with hardLinks off (slotCacheLinks off way back), a hard-linked clone counts missing, holds on off, and an idle one is made again as a copy", async (t) => {
  const p = keeper(t, [{ id: "slot1", idle: true }]);
  await p.caches.tick();
  const dir = slotCacheDir(p.root, "slot1");
  assert.deepEqual(missingSlotCaches(p.root, "slot1", undefined, undefined, true), ["uv", "npm", "ms-playwright", "cargo"]);
  assert.match(sharedLockBlockers(p.root, ["slot1"]).join("\n"), /sandbox slot1 lacks 3 of its \d+ cache clones \(uv, npm, ms-playwright;/);

  // the daemon restarts under on with hardLinks: false: a busy sandbox keeps its linked clone (its agents may use it), an idle one is copied
  const sbs = [{ id: "slot1", idle: false }];
  const on = keeper(t, sbs, { root: p.root, setting: "on", hardLinks: false });
  assert.equal(await on.caches.tick(), undefined);
  assert.deepEqual(readMarker(dir)!.linked, ["uv", "npm", "ms-playwright", "cargo"]);
  sbs[0]!.idle = true;
  const line = (await on.caches.tick())!;
  assert.match(line, /slot caches: slot1: completed from the shared seed .* made uv, npm, ms-playwright, cargo/);
  const m = readMarker(dir)!;
  assert.equal(m.linked, undefined);
  assert.notEqual(ino(path.join(dir, "uv", "archive-v0", "a1", "pkg", "__init__.py")), ino(seedDir(p.root, "uv", "archive-v0", "a1", "pkg", "__init__.py")));
  assert.deepEqual(sharedLockBlockers(p.root, ["slot1"]), []);
});

test("w9544: while lowDisk is true on ext4, existing unlinked full-copy idle clones are dedupe-refreshed to hard links", async (t) => {
  const sbs = [{ id: "slot1", idle: true }, { id: "slot2", idle: true }];
  const full = keeper(t, sbs, { hardLinks: false });
  await full.caches.tick();
  await full.caches.tick();
  assert.equal(readMarker(slotCacheDir(full.root, "slot1"))!.linked, undefined);
  assert.equal(readMarker(slotCacheDir(full.root, "slot2"))!.linked, undefined);

  const dedupe = keeper(t, sbs, { root: full.root, setting: "on", hardLinks: true, lowDisk: () => "the pool's disk is at critical" });
  const out = await dedupe.caches.tick();
  assert.ok(out);
  assert.ok(readMarker(slotCacheDir(full.root, "slot1"))!.linked?.includes("uv"));
  assert.ok(readMarker(slotCacheDir(full.root, "slot2"))!.linked?.includes("uv"));
  assert.equal(ino(path.join(slotCacheDir(full.root, "slot1"), "uv", "archive-v0", "a1", "pkg", "__init__.py")), ino(seedDir(full.root, "uv", "archive-v0", "a1", "pkg", "__init__.py")));

  // Next tick while still lowDisk: already-linked clones are NOT refreshed again
  assert.equal(await dedupe.caches.tick(), undefined);
});

// ---------------------------------------------------------------- the uv seed pruned first

test("the uv seed is pruned before it is cloned, so its garbage reaches no clone", async (t) => {
  const asked: number[] = [];
  const root = tmp(t);
  seeds(root);
  put(seedDir(root, "uv", "archive-v0", "garbage", "old.so"), "g".repeat(50_000));
  const p = keeper(t, [{ id: "slot1", idle: true }], {
    root,
    pruneSeedUv: async (ms) => {
      asked.push(ms);
      fs.rmSync(seedDir(root, "uv", "archive-v0", "garbage"), { recursive: true });
      return 50_000;
    },
  });
  await p.caches.tick();
  assert.deepEqual(asked, [SEED_UV_FRESH_MS], "once, for uv only");
  assert.ok(!fs.existsSync(path.join(slotCacheDir(root, "slot1"), "uv", "archive-v0", "garbage")));
  assert.ok(fs.existsSync(path.join(slotCacheDir(root, "slot1"), "uv", "archive-v0", "a1")));
});

test("a failed seed prune does not stop the clone", async (t) => {
  const p = keeper(t, [{ id: "slot1", idle: true }], { pruneSeedUv: async () => Promise.reject(new Error("uv gone")) });
  await p.caches.tick();
  assert.ok(readMarker(slotCacheDir(p.root, "slot1"))!.tools.includes("uv"));
});

test("UvCachePruner.fresh: runs when none ran, not again within maxAge, waits for one in progress, runs once it is older", async (t) => {
  const dir = tmp(t);
  const clock = { t: 1_000_000 };
  let runs = 0;
  let release: (() => void) | undefined;
  const pr = new UvCachePruner({
    dir,
    uv: () => "uv",
    now: () => clock.t,
    log: () => undefined,
    run: async () => {
      runs++;
      if (runs === 1) await new Promise<void>((r) => (release = r));
      return { out: "Removed 3 files (1.0MiB)" };
    },
  });
  const first = pr.fresh(SEED_UV_FRESH_MS);
  await new Promise((r) => setImmediate(r));
  const second = pr.fresh(SEED_UV_FRESH_MS);
  release!();
  assert.equal(await first, 2 ** 20);
  assert.equal(await second, 2 ** 20, "the one in progress, not a second run");
  assert.equal(runs, 1);
  clock.t += SEED_UV_FRESH_MS - 1;
  assert.equal(await pr.fresh(SEED_UV_FRESH_MS), undefined);
  clock.t += 2;
  await pr.fresh(SEED_UV_FRESH_MS);
  assert.equal(runs, 2);
});

// ---------------------------------------------------------------- the disk short of space

test("no clone or refresh while the disk is short of space; said once when it starts and once when it ends", async (t) => {
  let low: string | undefined = "the pool's disk is at warn";
  const p = keeper(t, [{ id: "slot1", idle: true }], { lowDisk: () => low });
  assert.equal(await p.caches.tick(), undefined);
  await p.caches.tick();
  assert.ok(!readMarker(slotCacheDir(p.root, "slot1")));
  assert.equal(p.log.length, 1);
  assert.match(p.log[0]!, /^slot caches: the disk is short of space \(the pool's disk is at warn\): no clone is made or refreshed/);
  assert.equal(await p.caches.ensure("agent7"), `slot caches: agent7: not cloned, the disk is short of space (the pool's disk is at warn) (w9062)`);
  assert.ok(!fs.existsSync(slotCacheDir(p.root, "agent7")));
  assert.equal(p.log.length, 1);
  low = undefined;
  await p.caches.tick();
  assert.match(p.log[1]!, /the disk is no longer short of space/);
  assert.ok(readMarker(slotCacheDir(p.root, "slot1")));

  // a clone older than a day is not refreshed while low either
  low = "the last clean-up pass ended below its soft free-space threshold";
  p.clock.t += 2 * 24 * 3600_000;
  const made = readMarker(slotCacheDir(p.root, "slot1"))!.made;
  await p.caches.tick();
  assert.equal(readMarker(slotCacheDir(p.root, "slot1"))!.made, made);
});

test("a lowDisk that throws counts as not low", async (t) => {
  const p = keeper(t, [{ id: "slot1", idle: true }], { lowDisk: () => { throw new Error("no pool"); } });
  await p.caches.tick();
  assert.ok(readMarker(slotCacheDir(p.root, "slot1")));
});

// ---------------------------------------------------------------- idle light folders wait for ensure under warn

test("under warn an idle light folder with no folder gets no clone from the tick; a busy one and a game sandbox do", async (t) => {
  const sbs = [
    { id: "agent3", idle: true },
    { id: "agent4", idle: false },
    { id: "slot2", idle: true },
  ];
  const p = keeper(t, sbs);
  for (let i = 0; i < 4; i++) await p.caches.tick();
  assert.ok(!fs.existsSync(slotCacheDir(p.root, "agent3")));
  assert.ok(readMarker(slotCacheDir(p.root, "agent4")));
  assert.ok(readMarker(slotCacheDir(p.root, "slot2")));
  // the portal makes agent3 (ensure), and its clone is made then
  await p.caches.ensure("agent3");
  assert.ok(readMarker(slotCacheDir(p.root, "agent3")));
});

// ---------------------------------------------------------------- the real copy and probe

test("hasBlockClone answers and leaves no probe file behind", (t) => {
  const d = tmp(t);
  const r = hasBlockClone(d);
  assert.equal(typeof r, "boolean");
  if (process.platform !== "linux") assert.equal(r, false, "libuv forces a clone on Linux only (ENOSYS elsewhere): links are made on Linux only");
  assert.deepEqual(fs.readdirSync(d), []);
});

test("workerCopier refuses a hard-linked copy off Linux", async () => {
  const copy = workerCopier({ platform: "darwin", run: async () => ({ code: 0, stdout: "", stderr: "" }), removeTree });
  await assert.rejects(copy("/a", "/b", { links: "keep", hardLink: true }), /hard-linked copies are made on Linux only/);
});

test("workerCopier on Linux: hardLink runs cp -al, a plain copy cp -a --reflink=auto", async (t) => {
  const d = tmp(t);
  const ran: string[][] = [];
  const copy = workerCopier({ platform: "linux", run: async (cmd, argv) => (ran.push([cmd, ...argv]), { code: 0, stdout: "", stderr: "" }), removeTree });
  await copy(d, path.join(d, "x"), { links: "keep", hardLink: true });
  await copy(d, path.join(d, "y"), { links: "keep" });
  assert.deepEqual(ran.map((r) => r.slice(0, 2)), [["cp", "-al"], ["cp", "-a"]]);
  assert.equal(ran[1]![2], "--reflink=auto");
});

test("Linux: the real cp -al shares the seed's inodes, and a clone's own unlink leaves the seed whole", { skip: process.platform !== "linux" }, async (t) => {
  const root = tmp(t);
  seeds(root);
  const copy = workerCopier({ platform: "linux", run: (cmd, argv) => new Promise((resolve) => {
    import("node:child_process").then(({ execFile }) => execFile(cmd, argv, (e, stdout, stderr) => resolve({ code: e ? 1 : 0, stdout, stderr })));
  }), removeTree });
  const p = keeper(t, [{ id: "slot1", idle: true }], { root, copy, blockClone: hasBlockClone });
  await p.caches.tick();
  const dir = slotCacheDir(root, "slot1");
  const linked = readMarker(dir)!.linked;
  if (hasBlockClone(dir)) assert.equal(linked, undefined, "a disk with reflinks clones instead");
  else {
    assert.deepEqual(linked, ["uv", "npm", "ms-playwright", "cargo"]);
    const f = path.join(dir, "uv", "archive-v0", "a2", "pkg", "big.so");
    assert.equal(ino(f), ino(seedDir(root, "uv", "archive-v0", "a2", "pkg", "big.so")));
    // uv cache prune in a slot unlinks: the seed keeps its file
    fs.rmSync(path.join(dir, "uv", "archive-v0", "a2"), { recursive: true });
    assert.equal(fs.statSync(seedDir(root, "uv", "archive-v0", "a2", "pkg", "big.so")).size, 10_000);
  }
  assert.ok(!fs.readdirSync(dir).some((n) => n.startsWith(MARKER + ".")));
});
