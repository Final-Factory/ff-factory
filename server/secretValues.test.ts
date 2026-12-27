// w1688: secrets masked by value, whatever their variable is called, in their common encodings, and in Claude Code's own
// transcripts in place. Fake secrets only, made at run time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { MIN_SECRET_LENGTH, addSecretEnv, addSecretValues, redactSecrets, redactValue, registerSecretValues, secretBytesMatcher, secretValueStats, secretValuesSince, secretValuesVersion, skippedSecrets } from './secrets.ts';
import { CliScrubber, inPlaceMask, scrubInPlace } from './cliScrub.ts';
import { ScrubThread } from './scrubInPlaceClient.ts';

const fake = (n = 20) => randomBytes(n).toString('base64url').slice(0, n);
const b64 = (v: string) => Buffer.from(v).toString('base64').replace(/=+$/, '');
const reset = () => registerSecretValues([]);

test('w1688: a secret under any name is masked by value: the vault names it in secretEnv, SECRET_ENV and token shapes find the rest', (t) => {
  t.after(reset);
  const pass = fake();
  const login = fake();
  const unnamed = fake();
  // FAKE_STEAM_LOGIN matches no name rule: masked because the spec says it is the vault's
  addSecretEnv({ FAKE_PASSWORD: pass, FAKE_STEAM_LOGIN: login, FAKE_NOTE: unnamed, PATH: '/usr/bin' }, ['FAKE_STEAM_LOGIN']);
  const out = redactSecrets(`FAKE_PASSWORD=${pass}\nFAKE_STEAM_LOGIN=${login}\nFAKE_NOTE=${unnamed}\nPATH=/usr/bin`);
  assert.ok(!out.includes(pass) && !out.includes(login), 'both masked');
  assert.match(out, new RegExp(`FAKE_PASSWORD=\\[redacted vault secret …${pass.slice(-4).replace(/[-]/g, '\\-')}\\]`));
  assert.ok(out.includes(`FAKE_NOTE=${unnamed}`), 'a variable no rule names and the spec does not list is not a secret');
  assert.ok(out.includes('PATH=/usr/bin'));
});

test('w1688: each value is masked in its encodings too: URL-encoded, base64, base64url and JSON-escaped', (t) => {
  t.after(reset);
  const v = `Fk3/+ "q"&é${fake(12)}`;
  addSecretValues([v]);
  const forms = [v, encodeURIComponent(v), encodeURIComponent(v).replace(/%[0-9A-F]{2}/g, (s) => s.toLowerCase()), b64(v), b64(v).replace(/\+/g, '-').replace(/\//g, '_'), Buffer.from(v).toString('base64')];
  for (const f of forms) {
    const out = redactSecrets(`x ${f} y`);
    assert.ok(!out.includes(f.replace(/=+$/, '')), `masked: form ${forms.indexOf(f)}`);
    assert.match(out, /\[redacted vault secret(?:, (?:URL-encoded|base64))? ….{4}\]/);
  }
  // in an event (JSON): the quote is escaped there, and redactValue's quick check still finds it
  const ev = redactValue({ kind: 'tool_result', text: `got ${v}` });
  assert.ok(!JSON.stringify(ev).includes(JSON.stringify(v).slice(1, -1)) && !ev.text.includes(v));
});

test('w1688: a value under 8 characters is skipped and named; a value under 16 shows none of its characters', (t) => {
  t.after(reset);
  const short = fake(MIN_SECRET_LENGTH - 2);
  const mid = fake(12);
  addSecretEnv({ FAKE_PIN_PASSWORD: short, FAKE_MID_SECRET: mid });
  assert.ok(skippedSecrets().includes('FAKE_PIN_PASSWORD'), 'the short one named');
  assert.ok(!skippedSecrets().includes('FAKE_MID_SECRET'));
  assert.equal(redactSecrets(`pin ${short}`), `pin ${short}`, 'not masked: it would rewrite ordinary words');
  assert.equal(redactSecrets(`mid ${mid}`), 'mid [redacted vault secret]', 'no last four of a 12-character value');
  const stats = secretValueStats();
  assert.equal(stats.values, 1);
  assert.ok(!JSON.stringify(stats).includes(mid) && !JSON.stringify(stats).includes(short), 'the stats hold names and counts only');
});

test('w1688: values learnt are versioned, so a scrubber looks back for the new ones only; minted ones need no look back', (t) => {
  t.after(reset);
  reset();
  const v0 = secretValuesVersion();
  const a = fake();
  assert.equal(addSecretValues([a]), 1);
  assert.equal(addSecretValues([a]), 0, 'known: nothing new');
  assert.deepEqual(secretValuesSince(v0), { values: [a], recent: false });
  const v1 = secretValuesVersion();
  addSecretValues([fake()], { recent: true });
  assert.equal(secretValuesSince(v1)?.recent, true);
});

test('w1688: scrubInPlace overwrites each match with a mask of its length, across chunk edges, and loses nothing appended', async (t) => {
  t.after(reset);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliscrub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const v = fake(24);
  addSecretValues([v]);
  const file = path.join(dir, 's.jsonl');
  const line = (o: object) => JSON.stringify(o) + '\n';
  fs.writeFileSync(file, line({ type: 'user', toolUseResult: { stdout: `FAKE_PASSWORD=${v}\nb64=${b64(v)}` } }) + line({ type: 'assistant', text: 'ok' }));
  const before = fs.statSync(file).size;
  const r = await scrubInPlace(file, secretBytesMatcher()!);
  assert.equal(r.count, 2);
  const after = fs.readFileSync(file, 'utf8');
  assert.equal(after.length, before, 'same length: nothing moved');
  assert.ok(!after.includes(v) && !after.includes(b64(v)));
  for (const l of after.split('\n').filter(Boolean)) JSON.parse(l);
  assert.equal(inPlaceMask(12).toString(), '[redacted**]');
  // appended after the scan: found from where the scan ended, the earlier bytes left as they are
  fs.appendFileSync(file, line({ more: v }));
  const r2 = await scrubInPlace(file, secretBytesMatcher()!, r.size);
  assert.equal(r2.count, 1);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(v));
  // a big file, the value across the edge of the 8 MB chunks
  const big = path.join(dir, 'big.jsonl');
  const edge = 8 * 1024 * 1024 - 10;
  fs.writeFileSync(big, Buffer.concat([Buffer.alloc(edge, 'a'), Buffer.from(v), Buffer.alloc(100, 'b')]));
  assert.equal((await scrubInPlace(big, secretBytesMatcher()!)).count, 1);
  assert.ok(!fs.readFileSync(big, 'latin1').includes(v));
});

test('w5888: with backScanAfter the bytes already there wait for it, while new writes are masked at once', async (t) => {
  t.after(reset);
  reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliroot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const v = fake(30);
  addSecretValues([v]);
  const old = path.join(root, 'F--sb', 'a.jsonl');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  // the pad: a scan from the size at start starts a value's length back, so it would mask an old value at the very end
  fs.writeFileSync(old, JSON.stringify({ stdout: `old ${v}`, pad: 'x'.repeat(500) }) + '\n');
  let go: () => void = () => undefined;
  const after = new Promise<void>((r) => (go = r));
  const s = new CliScrubber({ root, log: () => undefined, sweepMs: 3_600_000 }).start({ backScanAfter: after });
  t.after(() => s.stop());
  await s.sweep();
  assert.ok(fs.readFileSync(old, 'utf8').includes(v), 'the old bytes wait for the back-scan');
  fs.appendFileSync(old, JSON.stringify({ stdout: `new ${v}` }) + '\n');
  await s.sweep();
  const text = fs.readFileSync(old, 'utf8');
  assert.ok(text.includes(`old ${v}`) && !text.includes(`new ${v}`), 'the new write masked at once, from the size at start');
  go();
  const end = Date.now() + 5_000;
  while (fs.readFileSync(old, 'utf8').includes(v) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  await s.sweep();
  assert.ok(!fs.readFileSync(old, 'utf8').includes(v), 'the back-scan masks the old bytes once its promise resolves');
});

test('w1688: the CliScrubber masks what is already on disk once a value is learnt, and new writes as they come', async (t) => {
  t.after(reset);
  reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliroot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const v = fake(30);
  const old = path.join(root, 'F--sb', 'a.jsonl');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, JSON.stringify({ stdout: `FFSTEAM_PASSWORD=${v}` }) + '\n');
  const lines: string[] = [];
  const reports: { total: number; trigger: string }[] = [];
  const s = new CliScrubber({ root, log: (l) => lines.push(l), report: (r) => reports.push(r), sweepMs: 3_600_000 }).start();
  t.after(() => s.stop());
  await s.sweep();
  assert.ok(fs.readFileSync(old, 'utf8').includes(v), 'nothing known yet: nothing masked');
  addSecretValues([v]);
  await s.sweep();
  assert.ok(!fs.readFileSync(old, 'utf8').includes(v), 'the old copy masked once the value is known');
  assert.equal(reports.at(-1)?.trigger, 'back-scan');
  // a new write, in a new subagent folder: the watch (or the next sweep) masks it
  const sub = path.join(root, 'F--sb', 'sess', 'subagents', 'b.jsonl');
  fs.mkdirSync(path.dirname(sub), { recursive: true });
  fs.writeFileSync(sub, JSON.stringify({ text: `again ${v}` }) + '\n');
  const end = Date.now() + 10_000;
  while (fs.readFileSync(sub, 'utf8').includes(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 100));
    if (Date.now() > end - 5_000) await s.sweep();
  }
  assert.ok(!fs.readFileSync(sub, 'utf8').includes(v));
  // the scrub writes the mask before its pass logs (scrubInPlace is async since w3855), so the poll above can see the
  // file masked while the pass is still running: wait for it (sweep joins a running pass) before reading the log (w4038)
  await s.sweep();
  assert.ok(lines.length >= 2 && lines.every((l) => !l.includes(v)), 'the log names files and counts, never the value');
});

test('w6479: a file replaced by a shorter one under its name is scanned whole, and a gone file is forgotten at the sweep', async (t) => {
  t.after(reset);
  reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliroot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const v = fake(30);
  addSecretValues([v]);
  // in an extra folder (swept, not watched): no watch event forgets the old file before the sweep
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliextra-'));
  t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
  const f = path.join(extra, 'tasks', 'a.txt');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ pad: 'x'.repeat(2_000) }) + '\n');
  const s = new CliScrubber({ root, extraRoots: () => [extra], log: () => undefined, sweepMs: 3_600_000 }).start();
  t.after(() => s.stop());
  await s.sweep();
  const read = (s as unknown as { read: Map<string, number> }).read;
  assert.ok((read.get(f) ?? 0) > 2_000, 'the long file was read');
  // replaced by a shorter file whose value sits before the old size: a scan from the old size would miss it
  fs.rmSync(f);
  fs.writeFileSync(f, JSON.stringify({ stdout: `now ${v}`, pad: 'y'.repeat(1_000) }) + '\n');
  await s.sweep();
  assert.ok(!fs.readFileSync(f, 'utf8').includes(v), 'the shorter file is scanned from its start');
  s.stop();
  fs.rmSync(f);
  await s.sweep();
  assert.equal(read.has(f), false, 'the sweep forgets a file the walk no longer finds');
});

for (const known of ['scanned', 'listed at the start'] as const) {
  test(`w6479 review: a file made again longer under its name, ${known}, is scanned whole at the sweep`, async (t) => {
    t.after(reset);
    reset();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliroot-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const v = fake(30);
    addSecretValues([v]);
    // unwatched (an extra root): its deletion is never seen as it happens
    const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliextra-'));
    t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
    const f = path.join(extra, 'tasks', 'a.txt');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ pad: 'x'.repeat(2_000) }) + '\n');
    const s = new CliScrubber({ root, extraRoots: () => [extra], log: () => undefined, sweepMs: 3_600_000 });
    t.after(() => s.stop());
    // 'listed at the start': the portal's start lists it by size and identity, and its back-scan never comes in this test
    s.start(known === 'scanned' ? {} : { backScanAfter: new Promise(() => undefined) });
    if (known === 'scanned') await s.sweep();
    const read = (s as unknown as { read: Map<string, number> }).read;
    assert.ok((read.get(f) ?? 0) > 2_000, 'the old file is known');
    fs.rmSync(f);
    await s.pass('watch');
    // made again longer, its value before the old size: a scan from the old size would miss it
    fs.writeFileSync(f, JSON.stringify({ stdout: `now ${v}`, pad: 'y'.repeat(3_000) }) + '\n');
    await s.sweep();
    assert.ok(!fs.readFileSync(f, 'utf8').includes(v), 'the new file is scanned from its start');
  });
}

for (const how of ['made again at the same size', 'cut shorter in place'] as const) {
  test(`w6494 review: a file ${how} under its name is scanned whole at the sweep`, async (t) => {
    t.after(reset);
    reset();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliroot-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const v = fake(30);
    addSecretValues([v]);
    const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliextra-'));
    t.after(() => fs.rmSync(extra, { recursive: true, force: true }));
    const f = path.join(extra, 'tasks', 'a.txt');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const old = JSON.stringify({ pad: 'x'.repeat(2_000) }) + '\n';
    fs.writeFileSync(f, old);
    const s = new CliScrubber({ root, extraRoots: () => [extra], log: () => undefined, sweepMs: 3_600_000 });
    t.after(() => s.stop());
    s.start({});
    await s.sweep();
    const read = (s as unknown as { read: Map<string, number> }).read;
    assert.equal(read.get(f), Buffer.byteLength(old), 'the old file is known');
    let made: string;
    if (how === 'made again at the same size') {
      fs.rmSync(f);
      await s.pass('watch');
      const head = JSON.stringify({ stdout: `now ${v}`, pad: '' });
      made = JSON.stringify({ stdout: `now ${v}`, pad: 'y'.repeat(Buffer.byteLength(old) - Buffer.byteLength(head) - 1) }) + '\n';
      assert.equal(Buffer.byteLength(made), Buffer.byteLength(old));
    } else {
      // the same file (its identity kept), cut and written again shorter: a scan from the old size would read nothing
      made = JSON.stringify({ stdout: `now ${v}`, pad: 'y'.repeat(500) }) + '\n';
    }
    fs.writeFileSync(f, made);
    await s.sweep();
    assert.ok(!fs.readFileSync(f, 'utf8').includes(v), 'the file is scanned from its start');
  });
}

test('w10825: the scan on its thread masks as the one on the loop does, and answers a file it cannot open with its code', async (t) => {
  t.after(reset);
  reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-scrubthread-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const v = fake(31);
  addSecretValues([v]);
  const text = `${'x'.repeat(1024 * 1024 - 7)}${v} and ${v}\n`; // one across a chunk's edge
  const [a, b] = ['a.jsonl', 'b.jsonl'].map((n) => path.join(root, n));
  fs.writeFileSync(a, text);
  fs.writeFileSync(b, text);
  const said: string[] = [];
  const thread = new ScrubThread((why) => said.push(why));
  const m = secretBytesMatcher()!;
  assert.equal((await thread.scrub(a, m, 0)).count, 2);
  assert.equal((await scrubInPlace(b, m)).count, 2);
  assert.ok(fs.readFileSync(a).equals(fs.readFileSync(b)));
  await assert.rejects(thread.scrub(path.join(root, 'gone.jsonl'), m, 0), { code: 'ENOENT' });
  thread.end();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(said, [], 'an ended thread is no failure');
});

test('w10825: a thread that dies, or never starts, leaves no file unscanned', async (t) => {
  t.after(reset);
  reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-scrubthread-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const v = fake(32);
  addSecretValues([v]);
  const m = secretBytesMatcher()!;
  // One that cannot load, and one that dies holding a file.
  const dies = path.join(root, 'dies.mjs');
  fs.writeFileSync(dies, "import { parentPort } from 'node:worker_threads'; parentPort.on('message', () => process.exit(3));");
  for (const url of [pathToFileURL(path.join(root, 'none.mjs')), pathToFileURL(dies)]) {
    const f = path.join(root, 'a.jsonl');
    const said: string[] = [];
    const thread = new ScrubThread((why) => said.push(why), url);
    for (let i = 0; i < 2; i++) {
      fs.writeFileSync(f, `x ${v}\n`);
      assert.equal((await thread.scrub(f, m, 0)).count, 1);
      assert.ok(!fs.readFileSync(f, 'utf8').includes(v));
    }
    assert.equal(said.length, 1, 'told once');
    thread.end();
  }
});

test('w10825: the portal\'s scrubber (thread: true) back-scans for a value learnt, and logs no value', async (t) => {
  t.after(reset);
  reset();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-cliroot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const v = fake(33);
  const old = path.join(root, 'a.jsonl');
  fs.writeFileSync(old, `${v}\n`);
  const lines: string[] = [];
  const s = new CliScrubber({ root, log: (l) => lines.push(l), sweepMs: 3_600_000, thread: true }).start();
  t.after(() => s.stop());
  await s.sweep();
  addSecretValues([v]);
  await s.sweep();
  assert.equal(fs.readFileSync(old, 'utf8'), `${inPlaceMask(v.length)}\n`);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /masked 1 secret value\(s\) in place \(back-scan\)/);
  assert.ok(!lines[0].includes(v));
});
