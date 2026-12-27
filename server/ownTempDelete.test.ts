// w11186: the computer owner's own deny rule on forced deletes gives way inside a worker's own temp folder, and nowhere else.
// Every folder here is planted under a fresh folder of the test's own; the commands are judged, never run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { denyRules, ownTempDelete } from './ownTempDelete.ts';
import { sandboxGuard } from './guard.ts';
import { junctionRmSignalLine } from './junctionRmWarn.ts';

const slash = (p: string) => p.replace(/\\/g, '/');
const root = slash(fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11186-'))));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const tmp = `${root}/tmp/ffa-aaaa1111`;
const other = `${root}/tmp/ffa-bbbb2222`;
const sandbox = `${root}/sandboxes/agent1`;
for (const d of [`${tmp}/ffc/.git`, `${tmp}/branch`, `${tmp}/main`, `${tmp}/a b`, `${other}/clone`, `${sandbox}/repo`]) fs.mkdirSync(d, { recursive: true });
const link = (to: string, at: string) => fs.symlinkSync(to, at, process.platform === 'win32' ? 'junction' : undefined);
link(other, `${tmp}/out`);
link(sandbox, `${tmp}/box`);
fs.mkdirSync(`${root}/gone`); // Windows makes no junction to a missing folder
link(`${root}/gone`, `${tmp}/dangling`);
fs.rmdirSync(`${root}/gone`);

const posix = { skip: process.platform === 'win32' && 'Windows refuses every such delete (its own test below)' };
const RULES = ['Bash(git push --force *)', 'Bash(rm -rf *)'];
const env = { TMPDIR: tmp, TMP: tmp, TEMP: tmp, FF_SESSION_ID: 'aaaa1111' };
const judge = (cmd: string, e: Record<string, string | undefined> = env, rules = RULES) => ownTempDelete(cmd, { env: e, rules });
const runs = (cmd: string, want: string) => assert.deepEqual(judge(cmd), { kind: 'run', command: want }, cmd);
const refused = (cmd: string, why: RegExp, e = env as Record<string, string | undefined>) => {
  const r = judge(cmd, e);
  assert.equal(r.kind, 'refuse', `${cmd} -> ${JSON.stringify(r)}`);
  const reason = (r as { reason: string }).reason;
  assert.match(reason, why, cmd);
  assert.match(reason, /What to do: .*do not raise a card to a person/s, cmd);
};

/** The rewritten delete: from the real parent folder, by name. */
const del = (parent: string, names: string[], flags = ' -r -f') =>
  `(cd -P '${parent}' && { [ "$(/bin/pwd -P)" = '${parent}' ] || { echo 'w11186: the folder changed since it was checked; nothing deleted' >&2; false; }; } && rm${flags} -- ${names.map((n) => `'./${n}'`).join(' ')})`;

test('w11186: the two refused commands run, with the paths judged written out', posix, () => {
  runs('rm -rf "$TMPDIR/ffc"', del(tmp, ['ffc']));
  runs(
    'ff-leftovers list; ff-leftovers end; git -C "$TMPDIR/branch" status --short | head -5; rm -rf "$TMPDIR/branch" "$TMPDIR/main"; ls "$TMPDIR"',
    `ff-leftovers list; ff-leftovers end; git -C "$TMPDIR/branch" status --short | head -5; ${del(tmp, ['branch', 'main'])}; ls "$TMPDIR"`,
  );
});

test('w11186: other plain forms of a delete inside the folder run', posix, () => {
  runs('rm -rf $TMPDIR/ffc', del(tmp, ['ffc']));
  runs('rm -rf "${TMPDIR}/ffc/.git"', del(`${tmp}/ffc`, ['.git']));
  runs(`rm -rf '${tmp}/a b' && echo "step # 1 don't"`, `${del(tmp, ['a b'])} && echo "step # 1 don't"`);
  runs('rm -rf "$TMPDIR/ffc" >/dev/null 2>&1; du -sh "$TMPDIR"', `${del(tmp, ['ffc'])} >/dev/null 2>&1; du -sh "$TMPDIR"`);
  runs('rm -rf "$TMPDIR/main" "$TMPDIR/ffc/.git" 2>/dev/null', `{ ${del(tmp, ['main'])} && ${del(`${tmp}/ffc`, ['.git'])}; } 2>/dev/null`);
  runs('rm -rf "$TMP/not-there" "$TMP/no/way"; ls', 'true; ls');
  runs('rm -rf "$TMPDIR/ffc" "$TMPDIR/ffc/.git"; echo "exit $?"', `${del(tmp, ['ffc'])}; echo "exit $?"`);
  // A plain rm beside it stays a plain rm.
  runs('rm "$TMPDIR/main"; rm -rf "$TMPDIR/ffc"', `${del(tmp, ['main'], '')}; ${del(tmp, ['ffc'])}`);
});

test('w11186: a folder swapped for a link after the check is not followed', posix, () => {
  fs.mkdirSync(`${tmp}/deep/k`, { recursive: true });
  fs.mkdirSync(`${other}/k`);
  const r = judge('rm -rf "$TMPDIR/deep/k"') as { command: string };
  fs.renameSync(`${tmp}/deep`, `${tmp}/deep-old`);
  link(other, `${tmp}/deep`);
  for (const sh of ['/bin/bash', '/bin/zsh', '/bin/sh'].filter((x) => fs.existsSync(x))) {
    const ran = spawnSync(sh, ['-c', r.command], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(ran.status, 1, sh);
    assert.match(ran.stderr, /nothing deleted/);
    assert.ok(fs.existsSync(`${other}/k`), sh);
  }
  fs.unlinkSync(`${tmp}/deep`);
  fs.renameSync(`${tmp}/deep-old`, `${tmp}/deep`);
  assert.equal(spawnSync('/bin/sh', ['-c', r.command]).status, 0);
  assert.ok(!fs.existsSync(`${tmp}/deep/k`) && fs.existsSync(`${tmp}/deep`));
});

test('w11186: the temp folder itself, another session\'s folder and a sandbox are refused', posix, () => {
  for (const c of ['"$TMPDIR"', '$TMPDIR/', '"$TMPDIR//"', `'${tmp}'`]) refused(`rm -rf ${c}`, /is the temp folder itself/);
  refused(`rm -rf "${other}/clone"`, /not inside your temp folder/);
  refused(`rm -rf "${tmp}-2/x"`, /not inside your temp folder/);
  refused(`rm -rf "${sandbox}/repo"`, /not inside your temp folder/);
  refused(`rm -rf "$TMPDIR/ffc" "${sandbox}/repo"`, /not inside your temp folder/);
  for (const c of ['"$TMPDIR/../ffa-bbbb2222"', '$TMPDIR/ffc/..', '$TMPDIR/.', '$TMPDIR/ffc/', '$TMPDIR//ffc']) refused(`rm -rf ${c}`, /part, or ends in a slash/);
  for (const c of ['/', '~', '~/x', 'ffc', '.', '*', '""']) refused(`rm -rf ${c}`, /not written from|wildcard|not inside|empty path/);
});

test('w11186: a path through a link that leads out is refused, and so is the link itself', posix, () => {
  for (const c of ['out', 'out/clone', 'box', 'box/repo', 'dangling', 'dangling/x']) refused(`rm -rf "$TMPDIR/${c}"`, /through a link that leads out/);
});

test('w11186: a temp folder that is a link, or not the session\'s own, is refused', posix, () => {
  const swapped = `${root}/tmp/ffa-cccc3333`;
  link(other, swapped);
  refused('rm -rf "$TMPDIR/clone"', /not this session's own/, { TMPDIR: swapped, FF_SESSION_ID: 'cccc3333' });
  fs.mkdirSync(`${root}/person/ffa-dddd4444/x`, { recursive: true });
  link(`${root}/person/ffa-dddd4444`, `${root}/tmp/ffa-dddd4444`);
  refused('rm -rf "$TMPDIR/x"', /is a link/, { TMPDIR: `${root}/tmp/ffa-dddd4444`, FF_SESSION_ID: 'dddd4444' });
  refused('rm -rf "$TMPDIR/clone"', /not this session's own/, { TMPDIR: other, FF_SESSION_ID: 'aaaa1111' });
});

test('w11186: an unset, empty or foreign variable is refused', posix, () => {
  refused('rm -rf "$TMPDIR/ffc"', /unset or empty/, { FF_SESSION_ID: 'aaaa1111' });
  refused('rm -rf "$TMPDIR/ffc"', /unset or empty/, { TMPDIR: '', FF_SESSION_ID: 'aaaa1111' });
  refused('rm -rf "$TMP/ffc"', /\$TMP is unset or empty/, { ...env, TMP: undefined });
  refused('rm -rf "$TEMP/clone"', /\$TEMP is not your temp folder/, { ...env, TEMP: other });
  for (const c of ['"$TMPDIR/$S"', '"$S/ffc"', '"$TMPDIRX/ffc"', '"${TMPDIR:-/}/ffc"', "'$TMPDIR/ffc'"]) refused(`rm -rf ${c}`, /another variable/);
});

test('w11186: a command that could change what the delete meets is refused', posix, () => {
  refused(`ln -s ${other} "$TMPDIR/new"; rm -rf "$TMPDIR/new/clone"`, /it also runs `ln/);
  refused(`TMPDIR=${other}; rm -rf "$TMPDIR/clone"`, /it also runs `TMPDIR=/);
  refused(`TMPDIR=${other} rm -rf "$TMPDIR/clone"`, /it also runs/);
  refused('cd /tmp && bash x.sh; rm -rf "$TMPDIR/ffc"', /it also runs `bash/);
  refused('for i in 1; do rm -rf "$TMPDIR/ffc"; done', /it also runs/);
  refused('echo $(rm -rf /x)', /substitution/);
  const D = 'rm -rf "$TMPDIR/new/clone"';
  const L = `ln -sfn ${other} ${tmp}/new`;
  for (const c of [
    `ls () (${L}); ls; ${D}`,
    `echo "\${x:-"'"}"; ${L}; echo "\${x:-"'"}"; ${D}`,
    `cat =(${L}); ${D}`,
    `ls -d ${tmp}/a(e:'${L}':); ${D}`,
    `echo "\${a:=$}"; echo "\${b:=x[$a(${L})]}"; echo "\${z[b]}"; ${D}`,
    `echo "\${b@P}"; ${D}`,
    `echo x > ${tmp}/branch/.git/config; git -C ${tmp}/branch status; ${D}`,
    `echo "$TMPDIR[1]"; ${D}`,
    `echo x 2>${other}/f; ${D}`,
    `echo x>/dev/null/../../x; ${D}`,
    `{ ls; }; ${D}`,
  ]) refused(c, /it also runs|substitution, a group/);
  for (const c of ['sort -o /x /dev/null', 'uniq /dev/null /x', 'git log --output=/x', 'git -c core.fsmonitor=x status']) refused(`${c}; ${D}`, /it also runs/);
  refused('rm -rf "$TMPDIR/ffc" $(echo /x)', /substitution|another variable/);
  refused('rm -rf "$TMPDIR/ffc"\\\n/x', /an escape|special character|partly in quotes/);
  refused('rm -rf "$TMPDIR"/ffc', /partly in quotes/);
  refused('rm -rf $TMPDIR/{ffc,main}', /wildcard/);
  refused('rm -rf $TMPDIR/*', /wildcard/);
  refused('rm -rf "$TMPDIR/ffc"; rm "$TMPDIR/main" -r', /flag -r comes after a path/);
  refused(`test -v 'x[$(${L})]'; ${D}`, /it also runs `test/);
  refused('rm -rf --no-preserve-root "$TMPDIR/ffc"', /flag/);
});

test('w11186: on Windows the refusal names the rd form', () => {
  const r = ownTempDelete('rm -rf "$TMPDIR/ffc"', { env, rules: RULES, platform: 'win32' });
  assert.equal(r.kind, 'refuse');
  assert.match((r as { reason: string }).reason, /cmd \/\/c rd \/\/s \/\/q "\$\(cygpath -w "\$TMPDIR\/<name>"\)"/);
});

test('w11186: nothing acts without the owner\'s rule, or where the words are only text', () => {
  assert.deepEqual(judge('rm -rf "$TMPDIR/ffc"', env, []), { kind: 'none' });
  assert.deepEqual(judge('rm -rf /x', env, ['Bash(git clean -f*)']), { kind: 'none' });
  for (const c of ['rm "$TMPDIR/x"', 'echo "rm -rf /x"', 'git commit -m "no rm -rf here"', 'git commit -m "the \\`rm -rf x\\` rule"', 'echo "say \\"no; rm -rf /x ; \\" ok"', '# tidy; rm -rf /x\nls', "cat > f <<'END-A'\nrm -rf /x\nEND-A", 'cat > f <<\\EOF\nrm -rf /x\nEOF', "cat > f <<'E'\nrm -rf /x\nE\necho ok"]) assert.deepEqual(judge(c), { kind: 'none' }, c);
});

test('w11186: a rule that also names the rewritten form blocks every form', posix, () => {
  const r = judge('rm -rf "$TMPDIR/ffc"', env, ['Bash(rm:*)']);
  assert.equal(r.kind, 'refuse');
  assert.match((r as { reason: string }).reason, /blocks every form/);
});

test('w11186: the deny list is read from settings.json, and an unreadable file holds none', () => {
  const f = `${root}/settings.json`;
  fs.writeFileSync(f, JSON.stringify({ permissions: { deny: [...RULES, 5] } }));
  assert.deepEqual(denyRules(f), RULES);
  assert.deepEqual(denyRules(`${root}/none.json`), []);
});

test('w11186: through the whole guard: rewritten, refused with a reason, or left alone', async () => {
  const call = async (command: string, extra: object) => {
    const hook = sandboxGuard({ sandboxId: 'agent1', sandboxPath: sandbox, protectedPaths: [], env, prBase: () => undefined, evidence: () => undefined, log: () => {}, ...extra });
    const r = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command, timeout: 5 }, tool_use_id: 'x', session_id: 's', transcript_path: '', cwd: sandbox } as never, 'x', { signal: new AbortController().signal });
    return (r as { hookSpecificOutput?: Record<string, unknown> }).hookSpecificOutput;
  };
  const rules = { denyRules: () => RULES };
  if (process.platform !== 'win32') {
    const lines: string[] = [];
    const ran = await call('rm -rf "$TMPDIR/ffc"', { ...rules, log: (l: string) => lines.push(l) });
    // w11672: the guard's line for it is one the host's signal keeps.
    assert.deepEqual(lines, ["w11186 own temp delete let past the owner's rule: session=aaaa1111 sandbox=agent1"]);
    assert.equal(junctionRmSignalLine({ line: lines[0] }), lines[0]);
    assert.deepEqual(ran?.updatedInput, { command: del(tmp, ['ffc']), timeout: 5 });
    assert.equal(ran?.permissionDecision, undefined);
  }
  const no = await call(`rm -rf "${sandbox}/repo"`, rules);
  assert.equal(no?.permissionDecision, 'deny');
  assert.match(String(no?.permissionDecisionReason), /w11186/);
  assert.equal((await call('rm -rf "$TMPDIR/ffc"', {}))?.updatedInput, undefined);
});
