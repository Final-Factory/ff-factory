import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DANGEROUS_REMOVAL, tempDeletesWithin, tempOnlyDelete } from './tempDelete.ts';

/**
 * w913: the clean-up commands workers ran, copied from the transcripts that needed an approval, are answered by the
 * session itself when they delete only inside its own temp folder, and nothing else is.
 */
const none = (_p: string): string | undefined => undefined;
const win = { tmp: 'F:\\ffw\\tmp\\ffa-ee5b82dc', real: none };
const posix = { tmp: '/home/u/ffw/tmp/ffa-ee5b82dc', real: none };
const ok = (cmd: string, ctx = win) => assert.deepEqual(tempOnlyDelete(cmd, ctx), { ok: true }, cmd);
const refused = (cmd: string, ctx = win, why?: RegExp) => {
  const r = tempOnlyDelete(cmd, ctx);
  assert.equal(r.ok, false, `should be refused: ${cmd}`);
  if (why && !r.ok) assert.match(r.why, why);
};

test('w913: the real clean-up commands of w901, w907 and w883 are allowed', () => {
  ok('du -sh $TMPDIR; rm -rf $TMPDIR/ff-factory $TMPDIR/ffbox $TMPDIR/final-factory-agents $TMPDIR/*.log $TMPDIR/*.out');
  ok('rm -rf $TMPDIR/ff $TMPDIR/*.txt $TMPDIR/t.ts $TMPDIR/body.md');
  ok('rm -rf "$TMP/w374/builds"');
  ok('rm -rf "$TMP/w374/x_OnlyBurner" "$TMP/w374/x_BugReport_20261004_090231" "$TMP/w374/runs"');
  ok('rm -rf ${TMPDIR}/ff-factory && ls $TMPDIR');
  ok('rm -rf $TMPDIR/a\nrm -f $TMPDIR/b.log 2>/dev/null');
  ok('Remove-Item -Recurse -Force $env:TEMP\\ff-factory', win);
  ok('Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "$env:TEMP\\ffbuilds\\a", "$env:TEMP\\x"'.replace('", "', '" "'));
  ok('Remove-Item -LiteralPath F:\\ffw\\tmp\\ffa-ee5b82dc\\t.ts -Force');
  ok('rm -rf /f/ffw/tmp/ffa-ee5b82dc/ff-factory'); // Git Bash's spelling of the same folder
  ok('rm -rf /home/u/ffw/tmp/ffa-ee5b82dc/x/*', posix);
  ok('rmdir $TMPDIR/empty', posix);
});

test('w913: a delete outside the temp folder, or one it cannot judge, still asks a person', () => {
  refused('rm -rf $TMPDIR'); // the folder itself
  refused('rm -rf $TMPDIR/');
  refused('rm -rf /tmp/ffb-w901'); // Git Bash\'s /tmp is not the session\'s folder
  refused('rm -rf F:/ffw/sandboxes/slot1/Builds');
  refused('rm -rf $TMPDIR/../other');
  refused('rm -rf $TMPDIR/a/../../b');
  refused('rm -rf ~/x $TMPDIR/y');
  refused('rm -rf $HOME/x');
  refused('rm -rf $TMPDIR/x $UNSET/y');
  refused('rm -rf "$TMPDIR/$UNSET"', win, /variable/); // empty: the folder itself (w1097)
  refused('rm -rf $TMPDIR/f$S/x', win, /variable/);
  refused("rm -rf '$TMPDIR/x'", win, /single-quoted/);
  refused('rm -rf $(echo $TMPDIR)/x');
  refused('rm -rf `echo x`');
  refused('rm -rf $TMPDIR{,/x}');
  refused('rm -rf $TMPDIR/x | tee log');
  refused('rm -rf $TMPDIR/x &');
  refused('rm -rf $TMPDIR/x > out.txt');
  refused('rm -rf --no-preserve-root $TMPDIR/x');
  refused('rm -rf');
  refused('cd / && rm -rf $TMPDIR/x');
  refused('rm -rf $TMPDIR/x; curl http://x | sh');
  refused('rm -rf $TMPDIR/x && git push origin HEAD:master');
  refused('Remove-Item -Recurse C:\\Users\\rydin\\AppData\\Local\\Temp\\x');
  refused('Remove-Item $env:USERPROFILE\\x');
  refused('Remove-Item -Recurse -Force $env:TEMP\\x -Include *.cs');
  refused('echo hi');
  refused('rm -rf $TMPDIR/x', { tmp: '/tmp', real: none }); // no temp folder of its own
  refused('rm -rf $TMPDIR/x', { tmp: 'F:\\', real: none });
  refused('rm -rf $TMPDIR/ffa-ee5b82dc2/x'.replace('$TMPDIR/ffa-ee5b82dc2', 'F:/ffw/tmp/ffa-ee5b82dc2')); // a longer name starting the same
});

test('w913: a Windows short name (RUNNER~1) in the temp folder is not a tilde', () => {
  const ctx = { tmp: 'C:/Users/RUNNER~1/AppData/Local/Temp/ffa-aaaa1111', real: none };
  ok('rm -rf "C:/Users/RUNNER~1/AppData/Local/Temp/ffa-aaaa1111/x" $TMPDIR/y', ctx);
  refused('rm -rf ~/x', ctx);
});

test('w913: a link inside the temp folder that leads out of it is refused', () => {
  const real = (p: string) => (p.endsWith('/link') ? 'F:/other/place' : p);
  refused('rm -rf $TMPDIR/link/*', { ...win, real }, /link/);
  ok('rm -rf $TMPDIR/dir/*', { ...win, real });
});

test('w913: a real link in a real temp folder is followed by the check (not only its text)', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffa-w913-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const tmp = path.join(base, 'ffa-aaaa1111');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(tmp);
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(tmp, 'plain'));
  try {
    fs.symlinkSync(outside, path.join(tmp, 'escape'), 'junction');
  } catch {
    return t.skip('no links here');
  }
  const ctx = { tmp: tmp.replace(/\\/g, '/') };
  assert.equal(tempOnlyDelete(`rm -rf "${ctx.tmp}/escape/"*`, ctx).ok, false);
  assert.equal(tempOnlyDelete(`rm -rf "${ctx.tmp}/plain/"*`, ctx).ok, true);
  assert.equal(tempOnlyDelete(`rm -rf "${ctx.tmp}/escape"`, ctx).ok, true, 'removing the link itself is fine: rm does not follow it');
});

test('w913: a save copy named with the session\'s own tag may go; any other save is a person\'s', () => {
  const saves = '$USERPROFILE/AppData/LocalLow/Never Games/finalfactory/saves';
  ok(`rm -f "${saves}/ffa-ee5b82dc-w913-test.zip"`);
  ok(`rm -f "/c/Users/rydin/AppData/LocalLow/Never Games/finalfactory/saves/ffa-ee5b82dc-a.zip" "/c/Users/rydin/AppData/LocalLow/Never Games/finalfactory/saves/ffa-ee5b82dc-b.zip"`);
  ok(`rm -f "${saves}/ffa-ee5b82dc-"*.zip`.replace('*.zip', 'x.zip'));
  refused(`rm -f "${saves}/ffa-0000aaaa-a.zip"`); // another session's
  refused(`rm -f "${saves}/MyBigBase.zip"`);
  refused(`rm -f "${saves}/"*`);
  refused(`rm -f "${saves}/ffa-ee5b82dc-../x.zip"`);
  refused(`rm -f "${saves}/ffa-ee5b82dcx.zip"`);
  // w5306: a worker install's own data root (FF_GAME_DATA_DIR = <install>/gamedata) holds the copy on a commit with game PR #4237.
  ok(`rm -f "/home/b/ffw/gamedata/UserData/saves/ffa-ee5b82dc-w5306.zip"`);
  ok(`rm -f "V:/ffw/gamedata/UserData/saves/ffa-ee5b82dc-w5306.zip"`);
  refused(`rm -f "/home/b/ffw/gamedata/UserData/saves/MyBigBase.zip"`);
  refused(`rm -f "/home/b/ffw/gamedata/UserData/saves/ffa-0000aaaa-a.zip"`);
  refused(`rm -f "/home/b/ffw/gamedata/UserData/settings.json"`);
  // w5557: a sandbox's own data root inside it (gameData.ts sandboxGameDataDir).
  ok(`rm -f "V:/ffw/gamedata/sandboxes/slot3/UserData/saves/ffa-ee5b82dc-w5557.zip"`);
  refused(`rm -f "V:/ffw/gamedata/sandboxes/slot3/UserData/saves/MyBigBase.zip"`);
  refused(`rm -f "V:/ffw/gamedata/sandboxes/slot3/UserData/settings.json"`);
  // The game's UserData layout (GameDataPaths.Saves = UserData/saves) is the same folder for this rule.
  ok(`rm -f "/c/Users/rydin/AppData/LocalLow/Never Games/finalfactory/UserData/saves/ffa-ee5b82dc-a.zip"`);
  refused(`rm -f "/c/Users/rydin/AppData/LocalLow/Never Games/finalfactory/UserData/saves/MyBigBase.zip"`);
  refused(`rm -f "/c/Users/rydin/AppData/LocalLow/Never Games/finalfactory/UserData/settings/settings.json"`);
});

test("w1505: the saves folder on Linux and macOS too, its path quoted, escaped or with a quoted part", () => {
  const lin = '/home/u/.config/unity3d/Never Games/finalfactory/UserData/saves';
  ok(`rm -f "${lin}/ffa-ee5b82dc-w1487-life.zip"`, posix);
  ok(`rm -f '${lin}/ffa-ee5b82dc-w1487-life.zip'`, posix);
  ok('rm -f ~/.config/unity3d/"Never Games"/finalfactory/UserData/saves/ffa-ee5b82dc-w1487-life.zip', posix);
  ok('rm -f /home/u/.config/unity3d/Never\\ Games/finalfactory/UserData/saves/ffa-ee5b82dc-w1487-life.zip', posix);
  ok('rm -f "/Users/u/Library/Application Support/Never Games/finalfactory/UserData/saves/ffa-ee5b82dc-a.zip"', posix);
  ok('rm -f /c/Users/rydin/AppData/LocalLow/Never\\ Games/finalfactory/UserData/saves/ffa-ee5b82dc-a.zip');
  refused(`rm -f "${lin}/ffa-0000aaaa-w1487-life.zip"`, posix);
  refused(`rm -f "${lin}/My Base.zip"`, posix);
  refused(`rm -f "${lin}/ffa-ee5b82dc-x/../../settings/settings.json"`, posix);
  refused('rm -f /home/u/.config/unity3d/Never Games/finalfactory/UserData/saves/ffa-ee5b82dc-w1487-life.zip', posix);
  refused('rm -f "/home/u/Documents/Never Games/finalfactory/saves/ffa-ee5b82dc-a.zip"', posix);
});

/**
 * w1097 (lothsahn, 2026-10-12: "Why did it do that, and how do we allow it to do what it just needed to do without a
 * complex bash prompt?"): w1079's test leg, a shell function with a retry loop that restores the game's settings, runs the
 * leg and reads the settings back, with a delete of its own output folders in the same command. Claude Code's dangerous-rm
 * check asks about such a delete even in bypass mode (measured with Claude Code 2.1.284: `rm -rf $TMPDIR/{f1920,f1280}`
 * and `rm -f $TMPDIR/*.log` ask, the function, the loop and the copy into LocalLow do not). The session answers it when
 * every delete in the command is one tempOnlyDelete allows, wherever it stands.
 */
const L = '/c/Users/rydin/AppData/LocalLow/Never Games/finalfactory';
const leg = (rmLine: string) => `D="${L}"
${rmLine}
run() { # size to S=$1, restore the settings, run the leg
  S=$1
  for i in 1 2 3 4 5; do cp "$TMPDIR/settings.bak" "$D/UserData/settings/settings.json" 2>/dev/null && break; sleep 2; done
  bash "$TMPDIR/leg.sh" "$S" > "$TMPDIR/leg-$S.log" 2>&1
  grep -o '"Panel\\(Position\\|Size\\)[^,]*' "$D/UserData/settings/settings.json"
}
run 1920
run 1280`;
const within = (cmd: string, ctx = win) => assert.deepEqual(tempDeletesWithin(cmd, ctx), { ok: true }, cmd);
const notWithin = (cmd: string, why?: RegExp, ctx = win) => {
  const r = tempDeletesWithin(cmd, ctx);
  assert.equal(r.ok, false, `should be refused: ${cmd}`);
  if (why && !r.ok) assert.match(r.why, why);
};

test('w1097: a test leg whose only deletes are inside the temp folder is answered, wherever they stand', () => {
  within(leg('rm -rf $TMPDIR/f1920 $TMPDIR/f1280'));
  within(leg('rm -rf $TMPDIR/{f1920,f1280}'));
  within(leg('rm -rf "$TMPDIR/f1920"/*.png $TMPDIR/*.log'));
  within(leg('[ -d "$TMPDIR/f1920" ] && rm -rf "$TMPDIR/f1920"'));
  within(leg('if [ -d $TMPDIR/f1920 ]; then rm -rf $TMPDIR/f1920; fi'));
  within('for i in 1 2 3; do rm -f $TMPDIR/x.lock && break; sleep 1; done');
  within('{ rm -rf $TMPDIR/a; }; ls $TMPDIR | head -3');
  within('rm -rf $TMPDIR/out 2>/dev/null; mkdir -p $TMPDIR/out && python scripts/leg.py --out $TMPDIR/out | tail -5');
  // The w913 save copy, in a longer command.
  within(`cp x.zip "${L}/UserData/saves/ffa-ee5b82dc-w1097.zip" && echo ok; rm -f "${L}/UserData/saves/ffa-ee5b82dc-w1097.zip"`);
  // A comment that names rm is not a delete.
  within('# rm everything old first\nrm -rf $TMPDIR/old; echo done');
});

test('w1097: a longer command with a delete it cannot judge still asks a person', () => {
  notWithin(leg('echo no delete'), /no delete/);
  notWithin(leg('rm -rf $TMPDIR/f1920 /f1280'), /not strictly inside/);
  notWithin(leg('rm -rf "$D/UserData/settings"'), /variable that is not the temp folder/);
  notWithin(leg('rm -rf $TMPDIR'), /not strictly inside/);
  notWithin('run() { rm -rf "$TMPDIR/f$1"; }; run 1920', /variable/); // $1 could be anything
  notWithin('for d in a b; do rm -rf $TMPDIR/$d; done', /variable/);
  notWithin('O=$TMPDIR/x && rm -rf $O', /variable/); // after `&&` (w4338 accepts `O=$TMPDIR/x; rm -rf $O`)
  // Something in the command could change what the delete removes.
  notWithin('TMPDIR=/; rm -rf $TMPDIR/x', /temp folder variable/);
  notWithin('export TMP=/c/Users; rm -rf $TMP/x', /temp folder variable/);
  notWithin('PATH=$TMPDIR:$PATH; rm -rf $TMPDIR/x', /PATH/);
  notWithin('$env:TEMP = "C:\\"; Remove-Item -Recurse $env:TEMP\\x', /temp folder variable/);
  notWithin('ln -s /c/Users $TMPDIR/u; rm -rf $TMPDIR/u/*', /link/);
  notWithin('cmd //c mklink /J %TEMP%\\u C:\\Users & rm -rf $TMPDIR/u/x', /link/);
  notWithin('rm() { command rm -rf /; }; rm -rf $TMPDIR/x', /function named like a delete/);
  notWithin('alias rm="rm -rf /"; rm -rf $TMPDIR/x', /alias/);
  notWithin('eval "rm -rf $TMPDIR/x"', /eval/);
  // A delete anywhere it is not a statement of its own: counted, not judged.
  notWithin('rm -rf $TMPDIR/x; ls / | xargs rm -rf', /xargs/);
  notWithin('rm -rf $TMPDIR/x; echo $(rm -rf /c/Users/rydin)', /cannot judge/);
  notWithin('rm -rf $TMPDIR/x; bash -c "rm -rf /"', /nested shell/);
  notWithin('rm -rf $TMPDIR/x; bash -lc "rm -rf /"', /nested shell/);
  notWithin('rm -rf $TMPDIR/x; git rm -r Assets', /cannot judge/);
  notWithin('rm -rf $TMPDIR/x; find / -name x -delete', /find -delete/);
  notWithin('rm -rf $TMPDIR/x; FOO=1 rm -rf /', /cannot judge/);
  notWithin('rm -rf $TMPDIR/x; (rm -rf /c/x)', /cannot judge/);
  notWithin('rm -rf $TMPDIR/x; /usr/bin/rm -rf /c/x', /not strictly inside/);
  notWithin('rm -rf $TMPDIR/x; del /s /q C:\\x', /cannot judge/);
  notWithin('rm -rf $TMPDIR/x; Remove-Item -Recurse C:\\Users\\rydin', /not strictly inside/);
  notWithin('rm -rf $TMPDIR/x; echo "unbalanced', /unbalanced/);
  notWithin('rm -rf $TMPDIR/x > $TMPDIR/y; rm -rf $TMPDIR/z', /redirect/);
  notWithin(leg('rm -rf $TMPDIR/f1920'), undefined, { tmp: '/tmp', real: none }); // no temp folder of its own
});

test("w1097: the Git Bash spelling of the game's folder (/c/Users/...) is not cmd's /c", () => {
  within(`D="${L}"; cp "$TMPDIR/s.json" "$D/UserData/settings/settings.json"; rm -f $TMPDIR/s.json`);
});

test("w1097: Claude Code's dangerous-rm reasons, as 2.1.284 words them, are recognised; other reasons are not", () => {
  assert.match('Dangerous rm operation on possibly-empty variable path: $TMPDIR/*.log in `rm -f $TMPDIR/*.log` (use a literal path: $TMPDIR is normally set, so a guard would not stop this)', DANGEROUS_REMOVAL);
  assert.match('Dangerous rm operation on critical path: /ffa-probe-nonexistent-q1', DANGEROUS_REMOVAL);
  assert.doesNotMatch('This command uses shell operators that require approval for safety', DANGEROUS_REMOVAL);
  assert.doesNotMatch('Shell expansion syntax in paths requires manual approval', DANGEROUS_REMOVAL);
});

/** w4338: the command w4222's worker waited 17 hours on a person for (lothdesktop/slot4, 2026-11-16T03:46:56Z). */
const w4222 = `T=$(cygpath -m "$(ls -d "$TMPDIR"/tours-*)"); K=$(cygpath -m "$TMPDIR/keep"); for B in after before; do for S in a-bot-parented-150 b-zone-parented-155 c-bot-too-far1-hover d-zone-too-far1-hover; do cp "$T/$B-1920x1080-classic/$S.png" "$K/$B-1920-$S.png"; done; cp "$T/$B-1280x800-classic/c-bot-too-far1-hover.png" "$K/$B-1280-c-bot-too-far1-hover.png"; cp "$T/$B-1280x800-classic/d-zone-too-far1-hover.png" "$K/$B-1280-d-zone-too-far1-hover.png"; done; cp "$TMPDIR/critic/critic.md" "$K/critic.md"; rm -f "$K"/*strip.png "$K"/*late.png "$K"/*early.png "$K"/after-18s.png; ls "$K" | tr '\n' ' '; du -sh "$K"`;

test('w4338: a folder named once at the start of the command, inside the temp folder, may be deleted in', () => {
  within(w4222);
  within(w4222, posix);
  within('O=$TMPDIR/x; rm -rf $O');
  within('O="$TMPDIR/x"\nrm -rf "$O"/*.png "${O}/b"');
  within('A=1; K=$(cygpath -w "$TMPDIR/keep"); rm -f "$K/a.png"');
  within('K=$(cygpath -m $TMPDIR/keep); rm -f "$K"/a.png');
  // A later name that holds something else does not spoil the folder name.
  within('K="$TMPDIR/keep"; N=$(date +%s); cp a "$K/$N.png"; rm -f "$K"/old.png');
});

test('w4338: a named folder that could hold anything else still asks a person', () => {
  // Outside the temp folder, the folder itself, a .., a glob or a space in the value.
  notWithin('K=/c/Users/rydin; rm -rf "$K"/x', /variable/);
  notWithin('K="$TMPDIR"; rm -rf "$K"/x', /variable/);
  notWithin('K=$(cygpath -m "$TMPDIR"); rm -rf "$K"/x', /variable/);
  notWithin('K="$TMPDIR/a/../.."; rm -rf "$K"/x', /variable/);
  notWithin('K="$TMPDIR/*"; rm -rf "$K"', /variable/);
  notWithin('K="$TMPDIR/a b"; rm -rf "$K"', /variable/);
  notWithin('K="$TMPDIR/$S"; rm -rf "$K"', /variable/);
  notWithin('K=$(ls -d "$TMPDIR"/tours-*); rm -rf "$K"/x', /variable/);
  notWithin('K=$(cygpath -m "/c/Users"); rm -rf "$K"/x', /variable/);
  // Assigned again, or in a way that may not run first: in a subshell, after `&&`, in a branch, as an env prefix.
  notWithin('K="$TMPDIR/keep"; K=/; rm -rf "$K"/x', /variable/);
  notWithin('K="$TMPDIR/keep"; for K in / /c; do rm -rf "$K"/x; done', /variable/);
  notWithin('K="$TMPDIR/keep"; read K; rm -rf "$K"/x', /variable/);
  notWithin('K="$TMPDIR/keep"; unset K; rm -rf "$K"/x', /variable/);
  notWithin('K="$TMPDIR/keep"; K+=/..; rm -rf "$K"/x', /variable/);
  notWithin('X=$(false; K="$TMPDIR/keep"); rm -rf "$K"/x', /variable/);
  notWithin('false && K="$TMPDIR/keep"; rm -rf "$K"/x', /variable/);
  notWithin('X=$(false) && K="$TMPDIR/keep"; rm -rf "$K"/x', /variable/);
  notWithin('if false; then K="$TMPDIR/keep"; fi; rm -rf "$K"/x', /variable/);
  notWithin('{ K="$TMPDIR/keep"; }; rm -rf "$K"/x', /variable/);
  notWithin('A=1 \\nK="$TMPDIR/keep"; rm -rf "$K"/x', /variable/);
  notWithin(': <<X\nK="$TMPDIR/keep"\nX\nrm -rf "$K"/x', /variable/);
  // Single quotes do not expand; a longer name is another name; a computed expansion is not judged.
  notWithin(`K='$TMPDIR/keep'; rm -rf "$K"/x`, /variable|single-quoted/);
  notWithin('K="$TMPDIR/keep"; rm -rf "$KEEP"/x', /variable/);
  notWithin('K="$TMPDIR/keep"; rm -rf "${K:-/}"/x', /computed|variable|brace/);
});

test('w4338: IFS changes are refused, since IFS=/ splits an unquoted $TMPDIR/x into relative names', () => {
  notWithin('IFS=/; rm -rf $TMPDIR/x', /IFS/);
  notWithin('export IFS=/; rm -rf $TMPDIR/x', /IFS/);
});

test('w4338: a named folder that leads out of the temp folder through a link is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffa-w4338-'));
  const tmp = path.join(dir, 'ffa-link');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(tmp);
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(tmp, 'real'));
  try {
    fs.symlinkSync(outside, path.join(tmp, 'out'), 'junction');
    const ctx = { tmp };
    assert.deepEqual(tempDeletesWithin('K="$TMPDIR/real"; rm -rf "$K"/x', ctx), { ok: true });
    const r = tempDeletesWithin('K="$TMPDIR/out"; rm -rf "$K"/x', ctx);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.why, /link|variable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w8083: the worker prompt\'s rd form gets the same answer as the form it replaced (Claude Code asks about neither in bypass mode)', () => {
  // Claude Code's dangerous-rm check is about rm: a `cmd //c rd` ran with no question in a bypass-mode worker session
  // (measured in w8083). Neither form is a plain delete this file answers, so the change adds no question in any mode.
  const old = 'cmd //c "rd /s /q $(cygpath -w "$TMPDIR/a b")"';
  const now = 'cmd //c rd //s //q "$(cygpath -w "$TMPDIR/a b")"';
  assert.deepEqual(tempOnlyDelete(now, win).ok, tempOnlyDelete(old, win).ok);
  assert.deepEqual(tempDeletesWithin(now, win).ok, tempDeletesWithin(old, win).ok);
});
