// w8916 (security audit): Google credentials and a base64 private key block are masked by shape, like every other token.
// The values here are made up in the test, of the right shape and no real credential.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maybeTokenShape, redactTokenShapes } from '../shared/secretShapes.ts';
import { redactSecrets } from './secrets.ts';

const fill = (n: number, tail: string) => 'aB3_'.repeat(Math.ceil(n / 4)).slice(0, n - tail.length) + tail;

test('Google credentials are masked to their last four characters', () => {
  const access = `ya29.${fill(120, 'Wxyz')}`;
  const refresh = `1//0${fill(98, 'Qrst')}`;
  const client = `GOCSPX-${fill(28, 'Mnop')}`;
  const key = `AIza${fill(35, 'Ghij')}`;
  for (const [secret, masked] of [
    [access, 'ya29.[redacted …Wxyz]'],
    [refresh, '1//[redacted …Qrst]'],
    [client, 'GOCSPX-[redacted …Mnop]'],
    [key, 'AIza[redacted …Ghij]'],
  ]) {
    const text = `{"token":"${secret}"}\\nnext line`;
    assert.ok(maybeTokenShape(text), masked);
    const out = redactSecrets(text);
    assert.ok(!out.includes(secret), `${masked}: the value is gone`);
    assert.ok(out.includes(masked), `${masked}: got ${out}`);
    assert.equal(redactTokenShapes(out), out, `${masked}: masking twice changes nothing`);
  }
});

test('a private key block in base64 is masked; a certificate in base64 and ordinary text stay', () => {
  const pem = (kind: string) => `-----BEGIN ${kind}-----\n${fill(200, 'ZZZZ')}\n-----END ${kind}-----\n`;
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  for (const kind of ['OPENSSH PRIVATE KEY', 'PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY']) {
    const blob = b64(pem(kind));
    const out = redactSecrets(`key: ${blob}\n`);
    assert.ok(!out.includes(blob.slice(20, 60)), `${kind}: the block is gone`);
    assert.match(out, /\[redacted base64 [A-Z ]*private key\]/, kind);
  }
  const cert = `cert: ${b64(pem('CERTIFICATE'))}\n`;
  assert.equal(redactSecrets(cert), cert, 'a certificate is no secret');
  for (const plain of [
    'commit 0d4b3387561f9c1e2a7b8c9d0e1f2a3b4c5d6e7f and https://example.invalid/a//b/1//0 stay',
    'the ya29. prefix, GOCSPX- and AIza in prose stay',
    'a path like F:/ffw/1//0/short stays',
  ])
    assert.equal(redactSecrets(plain), plain);
});
