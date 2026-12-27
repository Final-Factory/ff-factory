# The fleet's GitHub throttle (w9813)

Every worker and the portal share a few GitHub accounts' tokens (lothsahn's above all, docs/vault.md section 13). GitHub
limits each account twice: 5,000 REST calls an hour (the *primary* limit), and per minute and at once (the *secondary*
limits: 100 requests at once, 900 points a minute for REST where a GET is 1 point and a write 5, 2,000 for GraphQL, code
search 10 a minute; [docs.github.com, "Rate limits for the REST API"](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).
When one worker bursts past a secondary limit, GitHub refuses **every** caller of that account, the portal included, for
minutes: merge-on-green, the CI queue and the PR state all stop.

## What happened on 2026-12-18

At 14:38:31 UTC a worker on w9805 ran a Python script that read the jobs of ~2,420 workflow runs with eight threads through
`urllib` on `api.github.com` (past gh and its shim). From 14:39:05 to 14:50:06 the portal's own calls were refused as rate
limited; `ff-pr merge` of FinalFactory #4798 (w9789) and of ff-factory #2354 (w9796) were refused. The hourly budget stood at
504–514 of 5,000 used in the windows around it, so this was the per-minute (secondary) limit, not the hourly one (inferred
from the measured budgets and the error text). Earlier episodes: w1186 (#378), w3758 (#923, the hourly reserve), and code
searches on 12-17.

## The design

```mermaid
flowchart LR
  W[worker: gh / ff-pr / ff-runs] -->|gh shim: gh/permit, gh/done| D[machine daemon]
  D -->|rpc gh_permit / gh_done / gh_runs / gh_jobs| P[portal: GhThrottle per account]
  P2[portal's own gh: CI waits, CI queue, merges] -->|throttledRun| P
  P -->|cached run history| W
```

- **One throttle per GitHub account, in the portal** (`shared/ghThrottle.ts`, `server/ghThrottleHub.ts`). The account is
  the token's GitHub user (from token health), so every worker of lothsahn's tokens counts against one budget. Workers send
  only a short fingerprint of the token (sha256, hex), never the token.
- **Limits** (`GH_LIMITS`): 10 gh commands at once per account and 450 points a rolling minute: half of GitHub's 900, since
  one gh command can make several requests and other tools share the account. Code search 8 a minute, other search 25.
- **Four lanes**, highest first: `merge` (`gh pr merge`, and `ff-pr merge`'s whole run), `portal` (the portal's CI waits,
  CI queue and PR reads), `worker` (a worker's gh), `bulk` (`--paginate`, `-L` over 100, `gh run download`). Each lane
  leaves slots, points and hourly calls free for the lanes above it (`keepFree`, `keepPoints`, `hourlyReserve`), so **a
  merge is never refused because a worker is pulling run history**. A worker cannot claim the portal or merge lanes through
  the RPC except `ff-pr merge`'s own merge.
- **GitHub's answers are honoured.** A refusal sets a cool-down on the account: `retry-after` when GitHub sends it; until
  `x-ratelimit-reset` when the hourly budget is out; else one minute, doubling per refusal in a row up to 15 minutes. Only
  the merge lane may try once during a cool-down.
- **Waiting, not failing.** A worker's gh waits for its turn up to 90 s (`FF_GH_MAX_WAIT_S`), `ff-pr merge` up to 10 minutes;
  past that it is refused with "held by FF Factory's GitHub throttle" and pointed at ff-runs. A rate-limited read or merge is
  tried again after the wait. If the portal cannot be reached, the shim runs gh as before (it fails open): the throttle must
  never be the reason a worker cannot use GitHub.
- **Long commands** (`gh run watch`, `gh pr checks --watch`, `gh run download`) give their slot back once started; `gh run
  watch` gets `--interval 30` unless it names its own. A download is a byte transfer of minutes, not API calls: on its first
  live quarter hour a bulk read waited 290 s behind two of them, with GitHub refusing nothing.
- The portal logs a line every 15 minutes: `github throttle, last 15 min (w9813): …` with calls, waits, holds and refusals
  per account and lane, and `github throttle (w9813): <who> waited N s in the <lane> lane …` for each of its own calls that
  waited a minute or more.
- **The daemons' delete checks take no lease (w11285).** Before a daemon deletes a folder it asks GitHub whether commits are
  saved (`machine/onGithub.ts`). Those calls stay outside the throttle, by decision: they are one-point GETs made one after another, at most 150 an
  hour per computer (3% of a login's 5,000), with none for an hour after GitHub refuses one, so they cannot make the
  burst that the throttle is for. A lease is given to a worker's session and the daemon has none, so it would need a message of its
  own between portal and daemon; and since the shim fails open, a lease would not limit them when the portal is away, while the cap
  does. Look again if the cap is raised, or if the 15-minute log line shows refusals while the workers' calls are few.

## ff-runs: run history without a fan-out

`ff-runs -R <owner/repo> [-w workflow] [-b branch] [-e event] [-s status] [-c sha] [--created range] [-L n] [--jobs] [--tsv]`
reads a repository's workflow runs (up to 1,000) and, with `--jobs`, each run's jobs, in **one** call to the portal. The
portal reads the pages one after another in the bulk lane and caches them: run lists for 5 minutes, a finished run's jobs
for good, so ten workers asking for the same history cost GitHub one read. Without the portal it reads the pages one after
another through gh. Only `Final-Factory/*` repositories.

## The fan-out guard

`server/ghFanOut.ts` refuses a worker's Bash command that calls GitHub in parallel, in the command or in a script file it
runs: thread or process pools, `concurrent.futures`, `multiprocessing`, asyncio gathers, `aiohttp`, `Promise.all`,
`xargs -P`, GNU parallel, PowerShell jobs, and `gh … &` in a loop. That is the shape of 2026-12-18 that goes around gh
(urllib on `api.github.com`), so the gh shim alone could not catch it. The refusal names ff-runs. A script handed to another script is judged too
when that one may run it: it reads its arguments and starts code, or its text cannot be read (w11665); the modules of its own
folders that it imports count as its text. A program that only
reads the file, or starts a named reader such as `git log` on it, is let through. The same hook now shares
one `/rate_limit` read per token among a process's workers for 2 seconds.

## Routing gh through the throttle, and why a shim

Options weighed for Windows, macOS and Linux:

| Route | Verdict |
| --- | --- |
| A `gh` shim first on the workers' PATH (chosen) | Sees every `gh` a shell runs, on all three OSes; already there for GitHub App tokens (`machine/ghApp.ts`), now installed for every run with `GH_TOKEN`. |
| An HTTPS proxy (`HTTPS_PROXY`) | gh's requests go through `CONNECT`, so a proxy sees only the host, not the request or GitHub's answer, without intercepting TLS with our own certificate on every machine. Rejected. |
| A gh extension | Runs only when called as `gh <ext>`; it cannot wrap `gh api`. Rejected. |
| A portal-side throttle only | Sees the portal's own calls, not a worker's gh. Used as well, for the portal's calls. |

**The Windows gap.** On Windows, Node's and Python's `spawn('gh')` find `gh.exe` and skip `gh.cmd`, so a script that runs
gh as a subprocess goes around the shim. `ff-pr` and `ff-runs` call the shim's script directly; the rest of that gap, and any
direct `api.github.com` client on every OS, is what the fan-out guard is for: one call at a time stays far below the limits.

## The burst test

`server/ghThrottle.test.ts`, "a burst": N workers each list 400 runs then read 400 runs' jobs on 8 threads at once (the
2026-12-18 script), against a fake GitHub with its 900-points-a-minute and 100-at-once limits and 400 ms per call, while the
portal reads PRs and its CI queue and four merges arrive at 10, 40, 90 and 200 s. Measured in that simulation:

| | refused by GitHub | most points in a minute | most at once | merges through |
| --- | --- | --- | --- | --- |
| 12 workers, no throttle | 290 of 1,168 calls | 900 | 96 | 2 of 4 |
| 12 workers, throttle | 0 of 1,675 | 351 | 9 | 4 of 4, in ~1 s |
| 24 workers, throttle | 0 of 3,571 | 357 | 9 | 4 of 4 |

The throttle holds a worker's calls back instead (233 waits at 12 workers): its history read takes longer, nobody else stops.
