// w11617: the commands a computer's no-players hold refuses and allows, for the guard's own tests and the two daemons' ones.
// They are only judged, never run.
const APP = '/w/build/FinalFactory.app';
const UNITY = '/Applications/Unity/Hub/Editor/6000.0.1f1/Unity.app/Contents/MacOS/Unity';

/** macOS `open` of the game or the FFU client, which `noGpuWork` let through before w11617. */
export const OPENED_PLAYERS = [
  'open FinalFactory.app',
  `open ${APP}/`,
  'open -a FinalFactory',
  'open -a FinalFactory.app',
  `/usr/bin/open -n -W -a ${APP} --args -ffSoloQuitAfterSeconds 30`,
  'open -na "FinalFactory" --args -batchmode',
  'open -aFinalFactory',
  'open --stdout /tmp/out --env A=1 -a FinalFactory',
  'open -b com.Never-Games.finalfactory',
  'open steam://rungameid/1',
  `open -a Terminal ${APP}/Contents/MacOS/FinalFactory`,
  'open -a FFU',
  'open /w/ffu/target/release/ffu',
  'nohup open -a FinalFactory &',
  'timeout 60 open -W -a FinalFactory',
  `A=${APP}; open -a "$A"`,
  `cp -R ${APP} /w/t.app && open /w/t.app`,
  "bash -c 'open -a FinalFactory.app'",
  `python3 -c 'import subprocess; subprocess.run(["open", "-a", "FinalFactory.app"])'`,
  `echo ${APP} | xargs open -a`,
  'find /w -maxdepth 1 -exec open -a FinalFactory \\;',
  'ff-leftovers launch open -a FinalFactory',
];

/** The routes `noGpuWork` refused already. */
export const STARTED_PLAYERS = [
  `python3 scripts/nightly/player_slots.py launch ${APP} -- -batchmode`,
  `${APP}/Contents/MacOS/FinalFactory -batchmode`,
  './FinalFactory.x86_64',
  'timeout -s TERM 60 ./FinalFactory.exe',
  `bash leg.sh ${APP}`,
  'cargo run -p ffu-client',
  'cargo run --release --bin ffu -- --seconds 5',
  './target/release/ffu --headless-window --frames 3',
  './target/release/ffu-client',
  'python3 scripts/nightly/player_slots.py acquire && ./FinalFactory.exe',
  `ffmpeg -f avfoundation -i 1 out.mp4 & ${APP}/Contents/MacOS/FinalFactory`,
];

export const ALLOWED_UNDER_NO_PLAYERS = [
  // The Unity editor, whose project folder may be called as the game is.
  `${UNITY} -projectPath /w/slot1`,
  `${UNITY} -projectPath /w/FinalFactory`,
  `${UNITY} -batchmode -projectPath /w/FinalFactory -buildOSXUniversalPlayer /w/out/FinalFactory.app`,
  `python3 scripts/unity_slot.py run -- ${UNITY} -projectPath /w/FinalFactory`,
  'open -a Unity --args -projectPath /w/FinalFactory',
  'open -a "Unity Hub"',
  'bash scripts/launch-editor.sh /w/FinalFactory',
  'python3 scripts/unity-bridge.py --project /w/FinalFactory eval "return 1;"',
  'bash scripts/nightly/build_player.sh /w/FinalFactory abc123 mac',
  // Builds and tests.
  'cargo build --release',
  'cargo build -p ffu-client',
  'cargo test --workspace',
  'cargo test -p ffu-client',
  // Headless FFU.
  'cargo run -p ffu-headless -- --ticks 100',
  './target/release/ffu-headless serve',
  './target/release/ffu-server --port 7777',
  // Stopping a player that runs, and the slots' upkeep.
  'pkill -x FinalFactory',
  `pkill -f ${APP}/Contents/MacOS/FinalFactory`,
  'killall FinalFactory',
  'pgrep -f target/release/ffu | xargs kill',
  'kill -TERM 123',
  `osascript -e 'quit app "FinalFactory"'`,
  'ff-leftovers end',
  'python3 scripts/nightly/player_slots.py mine',
  'python3 scripts/nightly/player_slots.py status',
  'python3 scripts/nightly/player_slots.py release 1',
  // Looking at a player's files, and words about one.
  `open -R ${APP}`,
  'open /w/FinalFactory',
  'open report.html',
  `ls ${APP}`,
  'git commit -m "open -a FinalFactory.app"',
  'ffmpeg -f avfoundation -i 1 out.mp4',
];

/** The game repo's scripts the commands above name, as far as the guard reads them: each names the player's file. */
export const readScript = (p: string): string | undefined =>
  /(?:^|[\\/])(?:player_slots|release-status)\.py$/.test(p) ? 'import subprocess\nsubprocess.run(["player/finalfactory.exe"])\n' : /(?:^|[\\/])build_player\.sh$/.test(p) ? 'python3 player_cache.py "$OUT/player/finalfactory.exe"\n' : undefined;
