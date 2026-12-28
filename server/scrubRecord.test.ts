// w11779: what the transcript scrubber already searched is kept across a restart, so a daemon that starts again reads only what was
// written since, and still finds each value. Fake secrets only, made at run time.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CliScrubber } from './cliScrub.ts';
import { ScrubRecord, trustedUpTo } from './scrubRecord.ts';
import { addSecretValues, registerSecretValues } from './secrets.ts';

const fake = (n = 30) => randomBytes(n).toString('base64url').slice(0, n);
const PAD = 'x'.repeat(200_000);

/** A machine: its transcripts, its record, and the bytes the scrubber asked for since `reads` was last cleared. */
function machine(t: TestContext) {
  registerSecretValues([]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-scrubrec-'));
  const root = path.join(dir, 'projects');
  const record = path.join(dir, 'app', 'scrub-record.jsonl');
  fs.mkdirSync(path.join(root, 'p'), { recursive: true });
  const reads = new Map<string, number>();
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...a: Parameters<typeof open>) => {
    const fh = await open(...a);
    const name = path.basename(String(a[0]));
    const read = fh.read.bind(fh) as (...x: unknown[]) => Promise<{ bytesRead: number }>;
    reads.set(name, reads.get(name) ?? 0);
    (fh as unknown as { read: unknown }).read = async (...x: unknown[]) => {
      const r = await read(...x);
      reads.set(name, reads.get(name)! + r.bytesRead);
      return r;
    };
    return fh;
  });
  let now: CliScrubber | undefined;
  const logs: string[] = [];
  t.after(() => {
    now?.stop();
    registerSecretValues([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    record,
    reads,
    logs,
    file: (n: string) => path.join(root, 'p', n),
    text: (n: string) => fs.readFileSync(path.join(root, 'p', n), 'utf8'),
    write: (n: string, s: string) => fs.writeFileSync(path.join(root, 'p', n), s),
    append: (n: string, s: string) => fs.appendFileSync(path.join(root, 'p', n), s),
    /** The daemon stops: what it knew is gone with it. */
    down() {
      now?.stop();
      now = undefined;
      registerSecretValues([]);
      reads.clear();
      logs.length = 0;
    },
    async up(values: string[], key = 'credential-1') {
      addSecretValues(values);
      // the watcher waits an hour: every scan below is one the test asked for
      now = new CliScrubber({ root, log: (l) => logs.push(l), sweepMs: 3_600_000, debounceMs: 3_600_000, record: { file: record, key } }).start();
      await now.sweep();
      await now.sweep();
    },
    async learn(values: string[], recent = false) {
      reads.clear();
      addSecretValues(values, { recent });
      await now!.sweep();
    },
  };
}
const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);

test('w11779: a restart reads only what was written since, at its start and when an agent brings the values back', async (t) => {
  const m = machine(t);
  const [token, vault] = [fake(), fake()];
  m.write('a.jsonl', `${PAD}${vault}\n`);
  m.write('b.jsonl', `${PAD}\n`);
  m.write('c.txt', `${PAD}\n`);
  await m.up([token]);
  assert.ok(sum(m.reads) >= 600_000, 'nothing recorded: every file read');
  await m.learn([vault]);
  assert.ok(!m.text('a.jsonl').includes(vault));
  assert.ok(sum(m.reads) >= 600_000, 'a value never looked for: every file read');

  m.down();
  m.append('b.jsonl', `while down ${vault} ${token}\n`);
  await m.up([token]);
  assert.ok(sum(m.reads) < 1_000, `only the new line at the start, not ${sum(m.reads)} bytes`);
  assert.ok(!m.reads.has('c.txt'), 'an untouched file is not opened');
  assert.ok(!m.text('b.jsonl').includes(token) && m.text('b.jsonl').includes(vault), 'the vault value is not known yet');
  // scanned to its end for the token already, but not for the value that comes back only now
  await m.learn([vault]);
  assert.ok(!m.text('b.jsonl').includes(vault), 'what was written before the value came back is masked');
  assert.ok(sum(m.reads) < 1_000, `only the new line for the value, not ${sum(m.reads)} bytes`);
});

test('w11779: several restarts without a value do not lose where its search ended', async (t) => {
  const m = machine(t);
  const [token, vault] = [fake(), fake()];
  m.write('a.jsonl', `${PAD}\n`);
  await m.up([token, vault]);
  for (let i = 0; i < 6; i++) {
    m.down();
    m.append('a.jsonl', `start ${i} ${vault}\n`);
    await m.up([token, fake()]);
  }
  await m.learn([vault]);
  assert.ok(!m.text('a.jsonl').includes(vault));
  assert.ok(sum(m.reads) < 2_000, `from where it was last searched, not ${sum(m.reads)} bytes`);
});

test('w11779: a value never looked for is looked for in every byte, a token minted just now in none', async (t) => {
  const m = machine(t);
  const [token, late, minted] = [fake(), fake(), fake()];
  m.write('a.jsonl', `${late}${PAD}\n`);
  await m.up([token]);
  m.down();
  await m.up([token]);
  assert.equal(sum(m.reads), 0);
  addSecretValues([minted], { recent: true });
  await m.learn([late]);
  assert.ok(!m.text('a.jsonl').includes(late));
  assert.ok(sum(m.reads) >= 200_000 && sum(m.reads) < 400_000);
  await m.learn([fake()], true);
  assert.ok(sum(m.reads) < 1_000);
});

test('w11779: a file made again, cut, or changed in place while the daemon was down is read whole', async (t) => {
  const m = machine(t);
  const token = fake();
  for (const n of ['again.jsonl', 'cut.jsonl', 'same.txt', 'grown.txt']) m.write(n, `${PAD}\n`);
  await m.up([token]);
  m.down();
  // made beside it and moved over it, so the name holds another file for certain
  m.write('new.tmp', `${token}${PAD}${PAD}\n`);
  fs.renameSync(m.file('new.tmp'), m.file('again.jsonl'));
  m.write('cut.jsonl', `${token} short\n`);
  m.write('same.txt', `${token}${PAD.slice(token.length)}\n`);
  fs.utimesSync(m.file('same.txt'), new Date(), new Date(Date.now() + 5_000));
  m.write('grown.txt', `${token}${PAD}\n`);
  await m.up([token]);
  for (const n of ['again.jsonl', 'cut.jsonl', 'same.txt', 'grown.txt']) assert.ok(!m.text(n).includes(token), n);
});

test('w11779: the record holds no value, and one of another credential or a damaged one counts as none', async (t) => {
  const m = machine(t);
  const token = fake();
  m.write('a.jsonl', `${PAD}\n`);
  await m.up([token]);
  const text = fs.readFileSync(m.record, 'utf8');
  assert.ok(!text.includes(token) && !text.includes(Buffer.from(token).toString('base64url')) && !text.includes('credential-1'));
  m.down();
  await m.up([token], 'credential-2');
  assert.ok(sum(m.reads) >= 200_000, 'another credential');
  for (const damaged of ['{', fs.readFileSync(m.record, 'utf8').split('\n')[0] + '\n', '']) {
    m.down();
    fs.writeFileSync(m.record, damaged);
    await m.up([token], 'credential-2');
    assert.ok(m.reads.get('a.jsonl')! >= 200_000, `damaged: ${damaged.slice(0, 5)}`);
    assert.ok(m.logs.some((l) => /is damaged/.test(l)));
  }
});

test('w11779: a file that could not be read is not recorded as searched', async (t) => {
  const m = machine(t);
  const [token, vault] = [fake(), fake()];
  m.write('a.jsonl', `${vault}${PAD}\n`);
  await m.up([token]);
  const open = fs.promises.open;
  const locked = t.mock.method(fs.promises, 'open', async (...a: Parameters<typeof open>) => {
    if (String(a[0]).endsWith('a.jsonl')) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return open(...a);
  });
  await m.learn([vault]);
  locked.mock.restore();
  assert.ok(m.text('a.jsonl').includes(vault));
  m.down();
  await m.up([token, vault]);
  assert.ok(!m.text('a.jsonl').includes(vault), 'the next start looks through it');
});

test('w11779: trustedUpTo and the merge of the oldest groups never claim more than was searched', () => {
  const s = (size: number, mtimeMs = 1, id = 'i') => ({ id, size, mtimeMs });
  assert.equal(trustedUpTo('a.jsonl', s(5), s(9, 2)), 5);
  assert.equal(trustedUpTo('a.txt', s(5), s(9, 2)), 0);
  assert.equal(trustedUpTo('a.txt', s(5), s(5)), 5);
  assert.equal(trustedUpTo('a.jsonl', s(5), s(4, 2)), 0);
  assert.equal(trustedUpTo('a.jsonl', s(5), s(9, 2, 'j')), 0);
  const r = new ScrubRecord({ file: 'unused', key: 'k' });
  for (let i = 1; i <= 6; i++) r.note([`value-${i}`], new Map([['a.jsonl', s(i * 10, i)], ...(i === 1 ? [] : [['b.jsonl', s(i, i)] as const])]), i);
  assert.equal(r.groups.length, 4);
  const oldest = r.groups.find((g) => g.macs.has(r.mac('value-3')))!;
  assert.ok(oldest.macs.has(r.mac('value-1')) && oldest.macs.has(r.mac('value-2')));
  assert.equal(oldest.files.get('a.jsonl')!.size, 10);
  assert.ok(!oldest.files.has('b.jsonl'), 'never searched for value-1');
});
