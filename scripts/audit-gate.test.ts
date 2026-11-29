import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ALLOW_FILE, allowProblems, auditWithRetry, evaluate, gatedAdvisories, isOutage, type AllowEntry, type AuditReport } from './audit-gate.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const TODAY = new Date('2026-11-24T12:00:00Z');

// The shape of web/'s `npm audit --omit=dev --json` on 2026-11-24 (w5519), cut down: lodash-es carries one high and
// one moderate advisory, chevrotain is high only through it, dompurify's advisories are low.
const REPORT = {
  vulnerabilities: {
    chevrotain: { severity: 'high', via: ['lodash-es'] },
    dompurify: {
      severity: 'low',
      via: [{ name: 'dompurify', title: 'IN_PLACE hook', url: 'https://github.com/advisories/GHSA-mrv2-3pqr-j5jr', severity: 'low' }],
    },
    'lodash-es': {
      severity: 'high',
      via: [
        { name: 'lodash-es', title: 'Code Injection via _.template', url: 'https://github.com/advisories/GHSA-r5fr-rjxr-66jc', severity: 'high' },
        { name: 'lodash-es', title: 'prototype pollution', url: 'https://github.com/advisories/GHSA-f23m-r3pf-42rh', severity: 'moderate' },
      ],
    },
  },
};

const entry = (over: Partial<AllowEntry> = {}): AllowEntry => ({
  advisory: 'GHSA-r5fr-rjxr-66jc',
  package: 'lodash-es',
  project: 'web',
  reason: 'No fixed version reachable through mermaid yet; _.template is not called.',
  request: 'w5519',
  until: '2026-12-20',
  ...over,
});

test('only high and critical advisories are gated, each once, by their own severity', () => {
  const a = gatedAdvisories('web', REPORT);
  assert.deepEqual(
    a.map((x) => `${x.package} ${x.id} ${x.severity}`),
    ['lodash-es GHSA-r5fr-rjxr-66jc high'],
  );
});

test('a failed npm audit (no network, no lockfile) fails the gate, never passes it', () => {
  assert.throws(() => gatedAdvisories('.', { error: { code: 'ENOLOCK', summary: 'no lockfile' } }), /ENOLOCK/);
});

test('an unlisted high advisory fails; a matching entry allows exactly it', () => {
  const advisories = gatedAdvisories('web', REPORT);
  assert.equal(evaluate(advisories, [], TODAY).failures.length, 1);
  const ok = evaluate(advisories, [entry()], TODAY);
  assert.deepEqual(ok.failures, []);
  assert.equal(ok.allowed.length, 1);
});

test('an entry is narrow: another project, package or advisory does not match', () => {
  const advisories = gatedAdvisories('web', REPORT);
  for (const over of [{ project: '.' }, { package: 'lodash' }, { advisory: 'GHSA-f23m-r3pf-42rh' }]) {
    const { failures } = evaluate(advisories, [entry(over)], TODAY);
    assert.ok(failures.some((f) => f.includes('GHSA-r5fr-rjxr-66jc') && f.startsWith('web:')), JSON.stringify(over));
    assert.ok(failures.some((f) => f.includes('matches nothing')), JSON.stringify(over));
  }
});

test('an entry needs a reason, a request and an until date at most 90 days away, and expires', () => {
  assert.deepEqual(allowProblems([entry()], TODAY), []);
  assert.match(allowProblems([entry({ reason: 'no fix' })], TODAY).join(), /reason/);
  assert.match(allowProblems([entry({ request: '' })], TODAY).join(), /request/);
  assert.match(allowProblems([entry({ until: '2026-11-23' })], TODAY).join(), /expired/);
  assert.deepEqual(allowProblems([entry({ until: '2026-11-24' })], TODAY), []);
  assert.match(allowProblems([entry({ until: '2027-03-01' })], TODAY).join(), /90 days/);
  assert.match(allowProblems([entry({ advisory: 'GHSA-*' })], TODAY).join(), /GHSA id/);
  assert.match(allowProblems([entry({ project: 'server' })], TODAY).join(), /project/);
});

test('the allowlist in the repo is well formed', () => {
  const file = JSON.parse(readFileSync(path.join(ROOT, ALLOW_FILE), 'utf8'));
  assert.ok(Array.isArray(file.allow));
  assert.deepEqual(allowProblems(file.allow, new Date()), []);
});

// What npm 11.19's `npm audit --json` printed when the audit endpoint answered 503 (w7083, reproduced against a local
// server answering 503; CI run 46303605097 printed the same warning), cut down. `error` has no code and an empty summary.
const OUTAGE_503: AuditReport = {
  message: '503 Service Unavailable - POST https://registry.npmjs.org/-/npm/v1/security/advisories/bulk',
  statusCode: 503,
  error: { summary: '', detail: '' },
};
// The same with no answer at all (connection refused).
const OUTAGE_NET: AuditReport = {
  message: 'request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed, reason: connect ECONNREFUSED 104.16.0.35:443',
  error: { summary: '', detail: '' },
};

const noWait = async () => {};
const runs = (...reports: AuditReport[]) => {
  let i = 0;
  const run = () => reports[Math.min(i++, reports.length - 1)];
  return { run, tries: () => i };
};

test('a 5xx or a network error is an outage; a 4xx, no lockfile or a clean report is not', () => {
  assert.equal(isOutage(OUTAGE_503), true);
  assert.equal(isOutage({ ...OUTAGE_503, statusCode: 502 }), true);
  assert.equal(isOutage(OUTAGE_NET), true);
  assert.equal(isOutage({ ...OUTAGE_503, statusCode: 404, message: '404 Not Found - POST ...' }), false);
  assert.equal(isOutage({ ...OUTAGE_503, statusCode: 429 }), false);
  assert.equal(isOutage({ error: { code: 'ENOLOCK', summary: 'no lockfile' } }), false);
  assert.equal(isOutage({ message: 'request to x failed, reason: something new', error: { summary: '' } }), false);
  assert.equal(isOutage(REPORT), false);
});

test('a 503 report thrown at gatedAdvisories names its status, never an empty reason', () => {
  assert.throws(() => gatedAdvisories('web', OUTAGE_503), /npm audit failed in web: 503 Service Unavailable/);
});

test('a 503 that recovers on a retry is audited as usual, and a high advisory in it still fails', async () => {
  const { run, tries } = runs(OUTAGE_503, OUTAGE_NET, REPORT);
  const waits: number[] = [];
  const result = await auditWithRetry('web', run, async (ms) => void waits.push(ms), [1, 2, 3], () => {});
  assert.equal(tries(), 3);
  assert.deepEqual(waits, [1, 2]);
  assert.ok('report' in result);
  assert.equal(evaluate(gatedAdvisories('web', result.report), [], TODAY).failures.length, 1);
});

test('a 503 through every retry is an outage: not checked, and the entries of that project are not called stale', async () => {
  const { run, tries } = runs(OUTAGE_503);
  const result = await auditWithRetry('web', run, noWait, [1, 2, 3], () => {});
  assert.equal(tries(), 4);
  assert.ok('outage' in result && /503.*4 tries/.test(result.outage));
  assert.deepEqual(evaluate([], [entry()], TODAY, ['web']).failures, []);
  assert.equal(evaluate([], [entry()], TODAY, ['.']).failures.length, 1);
});

test('a non-outage error is not retried and still fails the gate', async () => {
  for (const bad of [{ error: { code: 'ENOLOCK', summary: 'no lockfile' } }, { ...OUTAGE_503, statusCode: 400 }]) {
    const { run, tries } = runs(bad);
    const result = await auditWithRetry('.', run, noWait, [1, 2, 3], () => {});
    assert.equal(tries(), 1);
    assert.ok('report' in result);
    assert.throws(() => gatedAdvisories('.', result.report), /npm audit failed/);
  }
});

test('output npm audit cannot parse is never an outage: it throws out of the retry loop', async () => {
  await assert.rejects(auditWithRetry('.', () => JSON.parse('npm ERR! not json'), noWait, [1], () => {}), SyntaxError);
});
