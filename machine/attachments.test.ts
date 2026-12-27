// w11548: the daemon writes a message's files into a folder its agent can write in; never through a link the agent left there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { tmpDir } from '../server/testTmp.ts';
import type { AttachmentRef } from '../shared/types.ts';
import { fetchAttachments } from './attachments.ts';

const body = 'the attachment';
const ref = { id: 'att_abcdefghijkl', name: 'a.txt', size: body.length, sha256: createHash('sha256').update(body).digest('hex'), kind: 'other', mediaType: 'text/plain' } as unknown as AttachmentRef;

async function portal(t: { after(fn: () => void): void }) {
  const s = http.createServer((_q, r) => void r.end(body));
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok));
  t.after(() => void s.close());
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

test('an Inbox that is a link gets nothing', async (t) => {
  const dir = tmpDir('w11548-inbox-', t);
  const out = path.join(dir, 'out');
  const cwd = path.join(dir, 'cwd');
  fs.mkdirSync(out);
  fs.mkdirSync(cwd);
  fs.symlinkSync(out, path.join(cwd, 'Inbox'), 'junction');
  const [r] = await fetchAttachments(await portal(t), 'x', cwd, [ref]);
  assert.match(String(r.error), /is a link, not a folder/);
  assert.deepEqual(fs.readdirSync(out), []);
});

test('a link or a second name at the part file is replaced, not written through; a plain fetch works', async (t) => {
  const dir = tmpDir('w11548-part-', t);
  const url = await portal(t);
  const plain = await fetchAttachments(url, 'x', path.join(dir, 'plain'), [ref]);
  assert.equal(plain[0].error, undefined);
  assert.equal(fs.readFileSync(plain[0].path!, 'utf8'), body);
  const name = path.basename(plain[0].path!);
  for (const how of ['symlink', 'link'] as const) {
    const victim = path.join(dir, `victim-${how}`);
    fs.writeFileSync(victim, '');
    const inbox = path.join(dir, how, 'Inbox');
    fs.mkdirSync(inbox, { recursive: true });
    try {
      fs[`${how}Sync`](victim, path.join(inbox, `${name}.part`));
    } catch (e) {
      if (process.platform === 'win32' && (e as NodeJS.ErrnoException).code === 'EPERM') continue; // a file link needs a right there
      throw e;
    }
    const [r] = await fetchAttachments(url, 'x', path.join(dir, how), [ref]);
    assert.equal(r.error, undefined, how);
    assert.equal(fs.readFileSync(victim, 'utf8'), '', how);
    assert.equal(fs.readFileSync(r.path!, 'utf8'), body, how);
  }
});
