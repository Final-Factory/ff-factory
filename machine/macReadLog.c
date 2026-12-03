/*
 * The worker read log's macOS helper (w7024, stage 2 of w6599; docs/worker-fence.md "The read log"). Warn only: it reports the
 * files that processes below the live agent hosts open outside the allowlist, by path and program, never a file's contents, and
 * refuses nothing.
 *
 * It runs as root, as the LaunchDaemon com.finalfactory.readlog that the installer's one admin step registers
 * (scripts/worker/readLogDaemon.ts), from /Library/Application Support/FFFactoryReadLog/bin, a folder only root can write:
 *
 *   ffreadlog --serve <socket path> <the daemon's uid> <the daemon's LaunchAgent label>
 *
 * It serves a Unix socket in that root-only folder, to the daemon alone (review w7103 F1): the peer, read by its audit token
 * (LOCAL_PEERTOKEN), must be the very process launchd runs as the daemon's LaunchAgent job in that account's domain (pid read
 * by `launchctl print gui/<uid>/<label>`, as root; the same pid version as that live process's own token, so a pid handed out
 * again is no match), and not sandboxed. A worker of the same account, fenced or not, is no such process. One client at a
 * time. Only while a client is connected does it run /usr/bin/eslogger (Endpoint Security's own client, macOS 13 and
 * later) on fork, exec, exit and open; when the client goes, eslogger is stopped, so a daemon with daemon.json `readLog: off`
 * (which never connects) leaves no Endpoint Security client running. eslogger is a notify-only client: it can delay nothing.
 *
 * The lines it speaks after its hello are the Windows helper's (machine/winReadLog.cs): from the client `allow <path>`,
 * `exact <path>`, `work <path>`, `roots <pid>:<startedAt ms> ...`; to it `{"event":"hello","protocol":1}`, then `ready`,
 * `read`, `over`, `stat`, `root-refused`, `error`. A `read` or `over` line carries "session" for an orphaned worker's process (root
 * 0) whose environment names one (FF_SESSION_ID) and for its descendants (w7351); `over` is one line a minute for each root,
 * program and folder of the reads past MAX_PER_MINUTE, at most OVER_KEYS (the stat's "counted" is their total).
 *
 * Every followed process is known by its pid and its start time (microseconds), never its pid alone: macOS hands pids out
 * again. Endpoint Security delivers one client's events in order, so a process's fork, opens and exit come in the order they
 * happened and no event waits for a later one (the Windows helper's waiting rules are for ETW's per-CPU buffers). A lost exit
 * (Endpoint Security drops events when a client falls behind; global_seq_num shows the gap) is caught by the minute's sweep.
 *
 *   ffreadlog --daemon-pid <uid> <label>   the pid --serve takes as the daemon's, and its audit token (a check)
 *   ffreadlog --selftest      the following rules against a made-up process table (CI and the admin step run it)
 *   ffreadlog --local <uid>   the protocol on stdin and stdout and eslogger's lines from the file named by FFREADLOG_EVENTS
 *                             (tests only; it runs as whoever starts it, with that account's rights)
 */
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <dlfcn.h>
#include <bsm/libbsm.h>
#include <mach/mach.h>
#include <mach/mach_traps.h>

#define PROTOCOL 1
#define MAX_PER_MINUTE 600
#define SEEN_CAP 200000
#define OVER_KEYS 300 /* w7351: folders a minute's over-cap reads are counted under */
#define SESSION_MAX 64
#define PID_SLOTS 100000 /* macOS pids stay below PID_MAX, 99999 */
#define ROOT_BEFORE_MS 90000 /* machine/hostWatch.ts sameHost: 90 s before to 5 s after the host record's start time */
#define ROOT_AFTER_MS 5000
#define ESLOGGER "/usr/bin/eslogger"

extern char **environ;
int sandbox_check(pid_t pid, const char *operation, int type, ...);

/* ---------- output ---------- */

static int Out = -1; /* the client's socket, or stdout */
static bool OutBroken; /* a write to the client failed or timed out (5 s): the loop closes it (review w7103 F4) */
static char *Captured; /* selftest: what was said */
static size_t CapLen;

static void Say(const char *s) {
  size_t n = strlen(s);
  if (Captured) {
    Captured = realloc(Captured, CapLen + n + 2);
    memcpy(Captured + CapLen, s, n);
    CapLen += n;
    Captured[CapLen++] = '\n';
    Captured[CapLen] = 0;
    return;
  }
  if (Out < 0) return;
  if (OutBroken) return; /* one failed write ends the client: no later line goes after a half one (review w7113 N2) */
  char *b = malloc(n + 1);
  memcpy(b, s, n);
  b[n] = '\n';
  size_t off = 0;
  while (off < n + 1) {
    ssize_t w = write(Out, b + off, n + 1 - off);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) { OutBroken = true; break; }
    off += (size_t)w;
  }
  free(b);
}

/* JSON string escape into a buffer. */
static void Esc(char *dst, size_t cap, const char *s) {
  size_t o = 0;
  for (; *s && o + 7 < cap; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') { dst[o++] = '\\'; dst[o++] = (char)c; }
    else if (c < 0x20) o += (size_t)snprintf(dst + o, cap - o, "\\u%04x", c);
    else dst[o++] = (char)c;
  }
  dst[o] = 0;
}

static void Sayf(const char *fmt, ...) {
  char b[12288];
  va_list a;
  va_start(a, fmt);
  vsnprintf(b, sizeof b, fmt, a);
  va_end(a);
  Say(b);
}

static void Log(const char *fmt, ...) {
  char b[1024];
  va_list a;
  va_start(a, fmt);
  vsnprintf(b, sizeof b, fmt, a);
  va_end(a);
  time_t t = time(NULL);
  char ts[32];
  strftime(ts, sizeof ts, "%Y-%m-%dT%H:%M:%SZ", gmtime(&t));
  /* helper.log stays small (review w7103 F2): launchd appends to it, so it is cut at 1 MB on any line, not only at start */
  struct stat es;
  if (fstat(2, &es) == 0 && S_ISREG(es.st_mode) && es.st_size > (1 << 20)) ftruncate(2, 0);
  fprintf(stderr, "%s %s\n", ts, b);
}

/* ---------- the process table (sysctl), replaceable in the selftest ---------- */

typedef struct {
  int64_t start_us;
  uid_t ruid, uid;
  pid_t ppid;
} ProcInfo;

static bool RealLookup(pid_t pid, ProcInfo *p) {
  struct kinfo_proc kp;
  size_t len = sizeof kp;
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, pid};
  if (sysctl(mib, 4, &kp, &len, NULL, 0) != 0 || len < sizeof kp || kp.kp_proc.p_pid != pid) return false;
  p->start_us = (int64_t)kp.kp_proc.p_starttime.tv_sec * 1000000 + kp.kp_proc.p_starttime.tv_usec;
  p->ruid = kp.kp_eproc.e_pcred.p_ruid;
  p->uid = kp.kp_eproc.e_ucred.cr_uid;
  p->ppid = kp.kp_eproc.e_ppid;
  return true;
}

/* Every pid now, for the walks. */
static int RealAll(pid_t **out) {
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0};
  for (int tries = 0; tries < 5; tries++) {
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) != 0) return 0;
    len += len / 4 + 16 * sizeof(struct kinfo_proc);
    struct kinfo_proc *kp = malloc(len);
    if (sysctl(mib, 4, kp, &len, NULL, 0) != 0) { free(kp); if (errno == ENOMEM) continue; return 0; }
    int n = (int)(len / sizeof(struct kinfo_proc));
    *out = malloc(sizeof(pid_t) * (size_t)(n ? n : 1));
    for (int i = 0; i < n; i++) (*out)[i] = kp[i].kp_proc.p_pid;
    free(kp);
    return n;
  }
  return 0;
}

/* Whether a process's environment holds FF_SESSION_ID (KERN_PROCARGS2: argc, the executable path, argv, then the environment),
 * and its value as it stands (cut at cap; the caller checks it, w7351). */
static bool RealHasSession(pid_t pid, char *value, size_t cap) {
  int mib[3] = {CTL_KERN, KERN_PROCARGS2, pid};
  size_t len = 0;
  value[0] = 0;
  if (sysctl(mib, 3, NULL, &len, NULL, 0) != 0 || len < sizeof(int)) return false;
  char *b = malloc(len + 1);
  if (sysctl(mib, 3, b, &len, NULL, 0) != 0 || len < sizeof(int)) { free(b); return false; }
  b[len] = 0;
  int argc;
  memcpy(&argc, b, sizeof argc);
  size_t i = sizeof argc;
  while (i < len && b[i]) i++; /* the executable path */
  while (i < len && !b[i]) i++;
  for (int a = 0; a < argc && i < len; a++) { while (i < len && b[i]) i++; i++; }
  bool found = false;
  while (i < len) {
    if (b[i]) {
      if (strncmp(b + i, "FF_SESSION_ID=", 14) == 0 && b[i + 14]) { found = true; snprintf(value, cap, "%s", b + i + 14); break; }
      i += strlen(b + i);
    }
    i++;
  }
  free(b);
  return found;
}

static bool RealImage(pid_t pid, char *buf, size_t cap) {
  if (cap < PROC_PIDPATHINFO_MAXSIZE) return false;
  return proc_pidpath(pid, buf, (uint32_t)cap) > 0;
}

static bool RealSandboxed(pid_t pid) { return sandbox_check(pid, NULL, 0) > 0; }

static bool (*Lookup)(pid_t, ProcInfo *) = RealLookup;
static int (*AllPids)(pid_t **) = RealAll;
static bool (*HasSession)(pid_t, char *, size_t) = RealHasSession;
static bool (*Image)(pid_t, char *, size_t) = RealImage;
static bool (*Sandboxed)(pid_t) = RealSandboxed;
static int64_t (*NowMs)(void);
static int64_t RealNowMs(void) {
  struct timeval tv;
  gettimeofday(&tv, NULL);
  return (int64_t)tv.tv_sec * 1000 + tv.tv_usec / 1000;
}

/* ---------- state ---------- */

typedef struct {
  bool used;
  int64_t start_us;
  pid_t root; /* the agent host it is below (itself for a host); 0 for an orphan found at start */
  int64_t root_at; /* the host record's start time the daemon sent */
  bool is_root;
  int gone; /* minute sweeps that found it gone or another process on its pid */
  char *image;
  char session[SESSION_MAX + 1]; /* w7351: an orphan's FF_SESSION_ID, inherited by its descendants; "" for none (and under a live host) */
} Entry;

/* w7351: reads past the minute's cap, counted by root, program and folder (one sample path each) and said at the minute, so a
 * flood is in the log as counts rather than lost; past OVER_KEYS folders, only counted */
typedef struct {
  pid_t root;
  int64_t root_at;
  char session[SESSION_MAX + 1];
  char *image, *dir, *sample;
  long n;
} Over;
static Over Overs[OVER_KEYS];
static int OverN;

static uid_t Uid;
static Entry *Tracked; /* by pid */
static int TrackedCount;
static char **Allow, **Exact;
static int AllowN, ExactN;
static char Work[PATH_MAX];
static bool Seeded;
static uint64_t *Seen; /* open addressing, 0 = empty */
static size_t SeenSlots = 1 << 19, SeenN;
static int ThisMinute;
static long FileEvents, ProcEvents, Reported, Counted, Dropped, Lost, Unparsed;
static long long LastSeq = -1;
/* pid:rootAt pairs refused once (said once an hour) */
static char Refused[64][40];
static int RefusedN;

static void ClearOvers(void) {
  for (int i = 0; i < OverN; i++) { free(Overs[i].image); free(Overs[i].dir); free(Overs[i].sample); }
  OverN = 0;
}

static void ResetState(void) {
  if (Tracked) for (int i = 0; i < PID_SLOTS; i++) free(Tracked[i].image);
  free(Tracked);
  Tracked = calloc(PID_SLOTS, sizeof(Entry));
  TrackedCount = 0;
  for (int i = 0; i < AllowN; i++) free(Allow[i]);
  for (int i = 0; i < ExactN; i++) free(Exact[i]);
  free(Allow); free(Exact);
  Allow = Exact = NULL;
  AllowN = ExactN = 0;
  Work[0] = 0;
  Seeded = false;
  free(Seen);
  Seen = calloc(SeenSlots, sizeof(uint64_t));
  SeenN = 0;
  ThisMinute = 0;
  ClearOvers();
  FileEvents = ProcEvents = Reported = Counted = Dropped = Lost = Unparsed = 0;
  LastSeq = -1;
  RefusedN = 0;
}

static Entry *Get(pid_t pid) {
  if (pid <= 0 || pid >= PID_SLOTS || !Tracked[pid].used) return NULL;
  return &Tracked[pid];
}

/* Starts within a millisecond: Endpoint Security and sysctl read the same p_start, at microseconds or as printed. */
static bool SameStart(int64_t a, int64_t b) { return a == b || (a > b ? a - b : b - a) <= 1000; }

/* The entry for this pid only when its process is the one that started at `start_us` (unknown, -1: the pid alone is not enough). */
static Entry *Own(pid_t pid, int64_t start_us) {
  Entry *e = Get(pid);
  if (!e || start_us < 0 || !SameStart(e->start_us, start_us)) return NULL;
  return e;
}

static void Drop(pid_t pid) {
  Entry *e = Get(pid);
  if (!e) return;
  free(e->image);
  memset(e, 0, sizeof *e);
  TrackedCount--;
}

static void Track(pid_t pid, int64_t start_us, pid_t root, int64_t root_at, bool is_root, const char *image, const char *session) {
  if (pid <= 0 || pid >= PID_SLOTS) return;
  if (Tracked[pid].used) Drop(pid);
  Entry *e = &Tracked[pid];
  e->used = true;
  e->start_us = start_us;
  e->root = root;
  e->root_at = root_at;
  e->is_root = is_root;
  e->image = strdup(image ? image : "");
  snprintf(e->session, sizeof e->session, "%s", session ? session : "");
  TrackedCount++;
}

/* ---------- paths ---------- */

/* The Data volume's firmlinked view (/System/Volumes/Data/Users/...) is the same file as /Users/...: reported by its usual path. */
static const char *Canon(const char *p) {
  static const char data[] = "/System/Volumes/Data";
  size_t n = sizeof data - 1;
  if (strncmp(p, data, n) == 0 && p[n] == '/') return p + n;
  return p;
}

static bool UnderOrAt(const char *p, const char *a) {
  size_t n = strlen(a);
  if (n == 1 && a[0] == '/') return true;
  return strncmp(p, a, n) == 0 && (p[n] == 0 || p[n] == '/');
}

static bool Allowed(const char *p) {
  for (int i = 0; i < ExactN; i++) if (strcmp(p, Exact[i]) == 0) return true;
  for (int i = 0; i < AllowN; i++) if (UnderOrAt(p, Allow[i])) return true;
  return false;
}

static char *Trimmed(const char *s) {
  while (*s == ' ' || *s == '\t') s++;
  char *d = strdup(s);
  size_t n = strlen(d);
  while (n && (d[n - 1] == ' ' || d[n - 1] == '\r' || d[n - 1] == '\n')) d[--n] = 0;
  while (n > 1 && d[n - 1] == '/') d[--n] = 0;
  return d;
}

static uint64_t Hash(pid_t root, const char *image, const char *path) {
  uint64_t h = 1469598103934665603ULL;
  for (int i = 0; i < 4; i++) { h ^= (uint8_t)(root >> (8 * i)); h *= 1099511628211ULL; }
  for (const char *s = image; *s; s++) { h ^= (uint8_t)*s; h *= 1099511628211ULL; }
  h ^= 0xff; h *= 1099511628211ULL;
  for (const char *s = path; *s; s++) { h ^= (uint8_t)*s; h *= 1099511628211ULL; }
  return h ? h : 1;
}

/* true when already seen; else remembers it */
static bool SeenBefore(uint64_t h) {
  if (SeenN >= SEEN_CAP) { memset(Seen, 0, SeenSlots * sizeof(uint64_t)); SeenN = 0; }
  size_t i = h & (SeenSlots - 1);
  while (Seen[i]) {
    if (Seen[i] == h) return true;
    i = (i + 1) & (SeenSlots - 1);
  }
  Seen[i] = h;
  SeenN++;
  return false;
}

/* w7351: an FF_SESSION_ID worth naming a session by: letters, digits, '.', '_' and '-', 1 to SESSION_MAX of them */
static bool SessionOk(const char *v) {
  size_t n = strlen(v);
  if (n < 1 || n > SESSION_MAX) return false;
  for (; *v; v++) if (!((*v >= 'a' && *v <= 'z') || (*v >= 'A' && *v <= 'Z') || (*v >= '0' && *v <= '9') || *v == '.' || *v == '_' || *v == '-')) return false;
  return true;
}

/* ---------- roots and the walks ---------- */

/* Children of the followed processes, as the process table has them now: each of the daemon's account and started at or after
 * its parent (an older process naming a followed pid as its parent is no child of it). Repeated until nothing new is found. */
static void WalkChildren(void) {
  pid_t *all = NULL;
  int n = AllPids(&all);
  bool more = true;
  for (int pass = 0; more && pass < 64; pass++) {
    more = false;
    for (int i = 0; i < n; i++) {
      pid_t pid = all[i];
      if (pid <= 1 || Get(pid)) continue;
      ProcInfo pi;
      if (!Lookup(pid, &pi) || pi.ruid != Uid || pi.uid != Uid) continue;
      Entry *parent = Get(pi.ppid);
      if (!parent) continue;
      ProcInfo pp;
      if (!Lookup(pi.ppid, &pp) || !SameStart(pp.start_us, parent->start_us) || pi.start_us < parent->start_us) continue;
      char img[PROC_PIDPATHINFO_MAXSIZE] = "";
      Image(pid, img, sizeof img);
      /* checked again just before it is taken: the process on the pid must still be the one looked at */
      ProcInfo again;
      if (!Lookup(pid, &again) || again.start_us != pi.start_us) continue;
      Track(pid, pi.start_us, parent->root, parent->root_at, false, img, parent->session);
      more = true;
    }
  }
  free(all);
}

/* At the first roots: a sandboxed process of the daemon's account with no followed parent counts as a worker's only when its
 * environment carries FF_SESSION_ID or it runs a program from the work folder (the Windows helper's Low-orphan rule, w6715):
 * a tool whose shell exited, or one that ran on through a daemon restart. A person's sandboxed apps carry neither. */
static void SweepOrphans(void) {
  pid_t *all = NULL;
  int n = AllPids(&all);
  for (int i = 0; i < n; i++) {
    pid_t pid = all[i];
    if (pid <= 1 || Get(pid)) continue;
    ProcInfo pi;
    if (!Lookup(pid, &pi) || pi.ruid != Uid || pi.uid != Uid || Get(pi.ppid)) continue;
    if (!Sandboxed(pid)) continue;
    char img[PROC_PIDPATHINFO_MAXSIZE] = "";
    Image(pid, img, sizeof img);
    bool fromWork = Work[0] && img[0] && UnderOrAt(img, Work);
    char raw[256];
    bool has = HasSession(pid, raw, sizeof raw);
    if (!fromWork && !has) continue;
    ProcInfo again;
    if (!Lookup(pid, &again) || again.start_us != pi.start_us) continue;
    Track(pid, pi.start_us, 0, 0, false, img, has && SessionOk(raw) ? raw : NULL);
  }
  free(all);
}

static bool RefusedOnce(const char *key) {
  for (int i = 0; i < RefusedN; i++) if (strcmp(Refused[i], key) == 0) return false;
  if (RefusedN < 64) snprintf(Refused[RefusedN++], sizeof Refused[0], "%s", key);
  return true;
}

static void SetRoots(const char *list) {
  pid_t pids[256];
  int64_t ats[256];
  int n = 0;
  const char *s = list;
  while (*s && n < 256) {
    while (*s == ' ') s++;
    if (!*s) break;
    char tok[64];
    int k = 0;
    while (*s && *s != ' ' && k < 63) tok[k++] = *s++;
    tok[k] = 0;
    while (*s && *s != ' ') s++;
    char *colon = strchr(tok, ':');
    long pid = strtol(tok, NULL, 10);
    if (!colon || pid <= 0 || pid >= PID_SLOTS) {
      char e[200];
      Esc(e, sizeof e, tok);
      if (RefusedOnce(tok)) Sayf("{\"event\":\"root-refused\",\"root\":\"%s\",\"why\":\"no start time given\"}", e);
      continue;
    }
    pids[n] = (pid_t)pid;
    ats[n] = strtoll(colon + 1, NULL, 10);
    n++;
  }
  /* a host the daemon no longer names is no longer a host; its descendants stay followed until they exit */
  for (int pid = 1; pid < PID_SLOTS; pid++) {
    Entry *e = Get(pid);
    if (!e || !e->is_root) continue;
    bool named = false;
    for (int i = 0; i < n; i++) if (pids[i] == pid && ats[i] == e->root_at) named = true;
    if (!named) Drop(pid);
  }
  for (int i = 0; i < n; i++) {
    Entry *e = Get(pids[i]);
    if (e && e->is_root && e->root_at == ats[i]) continue;
    char key[40];
    snprintf(key, sizeof key, "%d:%lld", pids[i], (long long)ats[i]);
    ProcInfo pi;
    const char *why = NULL;
    if (!Lookup(pids[i], &pi)) why = "no such process";
    else if (pi.ruid != Uid || pi.uid != Uid) why = "its process runs as another account than the daemon's";
    else {
      int64_t startMs = pi.start_us / 1000;
      if (startMs < ats[i] - ROOT_BEFORE_MS || startMs > ats[i] + ROOT_AFTER_MS) why = "its process started at another time than its host";
    }
    if (why) {
      if (RefusedOnce(key)) Sayf("{\"event\":\"root-refused\",\"root\":\"%d\",\"why\":\"%s\"}", pids[i], why);
      continue;
    }
    char img[PROC_PIDPATHINFO_MAXSIZE] = "";
    Image(pids[i], img, sizeof img);
    Track(pids[i], pi.start_us, pids[i], ats[i], true, img, NULL);
  }
  if (!Seeded) { Seeded = true; SweepOrphans(); }
  WalkChildren();
}

static void Command(char *line) {
  char *l = line;
  while (*l == ' ') l++;
  size_t n = strlen(l);
  while (n && (l[n - 1] == '\r' || l[n - 1] == '\n' || l[n - 1] == ' ')) l[--n] = 0;
  if (strncmp(l, "allow ", 6) == 0) {
    char *p = Trimmed(l + 6);
    if (p[0] == '/') { Allow = realloc(Allow, sizeof(char *) * (size_t)(AllowN + 1)); Allow[AllowN++] = p; } else free(p);
  } else if (strncmp(l, "exact ", 6) == 0) {
    char *p = Trimmed(l + 6);
    if (p[0] == '/') { Exact = realloc(Exact, sizeof(char *) * (size_t)(ExactN + 1)); Exact[ExactN++] = p; } else free(p);
  } else if (strncmp(l, "work ", 5) == 0) {
    char *p = Trimmed(l + 5);
    snprintf(Work, sizeof Work, "%s", p);
    free(p);
  } else if (strncmp(l, "roots", 5) == 0) SetRoots(l + 5);
}

/* ---------- eslogger's JSON, read for the few fields used ---------- */

typedef struct {
  const char *s;
  size_t i, n;
  char path[512];
  size_t plen;
  /* what is kept */
  char kind[16];
  long long pid, ruid, euid, cpid, cruid, ceuid, xeuid, seq;
  int64_t start, cstart;
  char *image, *cimage, *ximage, *file;
} Ev;

static void SetStr(char **dst, const char *v, size_t n) {
  free(*dst);
  *dst = malloc(n + 1);
  memcpy(*dst, v, n);
  (*dst)[n] = 0;
}

/* "2026-11-29T16:52:20.123456Z" (or a number of seconds) to microseconds; -1 when it is neither */
static int64_t ParseTime(const char *v, bool isString) {
  if (!isString) return (int64_t)(strtod(v, NULL) * 1e6);
  struct tm tm = {0};
  int frac = 0, digits = 0;
  const char *p = v;
  if (sscanf(p, "%4d-%2d-%2dT%2d:%2d:%2d", &tm.tm_year, &tm.tm_mon, &tm.tm_mday, &tm.tm_hour, &tm.tm_min, &tm.tm_sec) != 6) return -1;
  p += 19;
  if (*p == '.') {
    for (p++; *p >= '0' && *p <= '9'; p++) if (digits < 6) { frac = frac * 10 + (*p - '0'); digits++; }
    while (digits < 6) { frac *= 10; digits++; }
  }
  tm.tm_year -= 1900;
  tm.tm_mon -= 1;
  time_t t = timegm(&tm);
  return (int64_t)t * 1000000 + frac;
}

static void Keep(Ev *e, const char *val, size_t vlen, bool isString) {
  const char *k = e->path;
  char num[64];
  if (!isString) { size_t m = vlen < 63 ? vlen : 63; memcpy(num, val, m); num[m] = 0; }
  long long v = isString ? 0 : strtoll(num, NULL, 10);
  if (strcmp(k, "process.audit_token.pid") == 0) e->pid = v;
  else if (strcmp(k, "process.audit_token.ruid") == 0) e->ruid = v;
  else if (strcmp(k, "process.audit_token.euid") == 0) e->euid = v;
  else if (strcmp(k, "process.start_time") == 0) { char t[64]; size_t m = vlen < 63 ? vlen : 63; memcpy(t, val, m); t[m] = 0; e->start = ParseTime(t, isString); }
  else if (strcmp(k, "process.executable.path") == 0 && isString) SetStr(&e->image, val, vlen);
  else if (strcmp(k, "event.fork.child.audit_token.pid") == 0) e->cpid = v;
  else if (strcmp(k, "event.fork.child.audit_token.ruid") == 0) e->cruid = v;
  else if (strcmp(k, "event.fork.child.audit_token.euid") == 0) e->ceuid = v;
  else if (strcmp(k, "event.fork.child.start_time") == 0) { char t[64]; size_t m = vlen < 63 ? vlen : 63; memcpy(t, val, m); t[m] = 0; e->cstart = ParseTime(t, isString); }
  else if (strcmp(k, "event.fork.child.executable.path") == 0 && isString) SetStr(&e->cimage, val, vlen);
  else if (strcmp(k, "event.exec.target.executable.path") == 0 && isString) SetStr(&e->ximage, val, vlen);
  else if (strcmp(k, "event.exec.target.audit_token.euid") == 0) e->xeuid = v;
  else if (strcmp(k, "event.open.file.path") == 0 && isString) SetStr(&e->file, val, vlen);
  else if (strcmp(k, "global_seq_num") == 0) e->seq = v;
}

static void Ws(Ev *e) { while (e->i < e->n && (e->s[e->i] == ' ' || e->s[e->i] == '\t' || e->s[e->i] == '\r' || e->s[e->i] == '\n')) e->i++; }

static void PutUtf8(char *o, size_t *k, unsigned cp) {
  if (cp < 0x80) o[(*k)++] = (char)cp;
  else if (cp < 0x800) { o[(*k)++] = (char)(0xc0 | (cp >> 6)); o[(*k)++] = (char)(0x80 | (cp & 0x3f)); }
  else if (cp < 0x10000) { o[(*k)++] = (char)(0xe0 | (cp >> 12)); o[(*k)++] = (char)(0x80 | ((cp >> 6) & 0x3f)); o[(*k)++] = (char)(0x80 | (cp & 0x3f)); }
  else { o[(*k)++] = (char)(0xf0 | (cp >> 18)); o[(*k)++] = (char)(0x80 | ((cp >> 12) & 0x3f)); o[(*k)++] = (char)(0x80 | ((cp >> 6) & 0x3f)); o[(*k)++] = (char)(0x80 | (cp & 0x3f)); }
}

/* A string at e->i (on its quote), unescaped into out (cap bytes); returns false on a malformed line. */
static bool Str(Ev *e, char *out, size_t cap, size_t *len) {
  if (e->i >= e->n || e->s[e->i] != '"') return false;
  e->i++;
  size_t k = 0;
  while (e->i < e->n) {
    char c = e->s[e->i++];
    if (c == '"') { if (out) out[k < cap ? k : cap - 1] = 0; *len = k < cap ? k : cap - 1; return true; }
    if (c == '\\') {
      if (e->i >= e->n) return false;
      char x = e->s[e->i++];
      unsigned cp = 0;
      switch (x) {
        case 'n': cp = '\n'; break;
        case 't': cp = '\t'; break;
        case 'r': cp = '\r'; break;
        case 'b': cp = '\b'; break;
        case 'f': cp = '\f'; break;
        case 'u': {
          if (e->i + 4 > e->n) return false;
          char h[5] = {0};
          memcpy(h, e->s + e->i, 4);
          e->i += 4;
          cp = (unsigned)strtoul(h, NULL, 16);
          if (cp >= 0xd800 && cp < 0xdc00 && e->i + 6 <= e->n && e->s[e->i] == '\\' && e->s[e->i + 1] == 'u') {
            memcpy(h, e->s + e->i + 2, 4);
            unsigned lo = (unsigned)strtoul(h, NULL, 16);
            if (lo >= 0xdc00 && lo < 0xe000) { e->i += 6; cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00); }
          }
          break;
        }
        default: cp = (unsigned char)x;
      }
      if (out && k + 4 < cap) PutUtf8(out, &k, cp);
      else k += 4;
    } else {
      if (out && k + 1 < cap) out[k] = c;
      k++;
    }
  }
  return false;
}

static bool Value(Ev *e, int depth);

static bool Object(Ev *e, int depth) {
  e->i++; /* { */
  Ws(e);
  if (e->i < e->n && e->s[e->i] == '}') { e->i++; return true; }
  while (e->i < e->n) {
    Ws(e);
    char key[128];
    size_t klen;
    if (!Str(e, key, sizeof key, &klen)) return false;
    size_t saved = e->plen;
    if (e->plen + klen + 2 < sizeof e->path) {
      if (e->plen) e->path[e->plen++] = '.';
      memcpy(e->path + e->plen, key, klen);
      e->plen += klen;
      e->path[e->plen] = 0;
    }
    /* the event's kind: the first key under "event" */
    if (depth == 1 && strncmp(e->path, "event.", 6) == 0 && !e->kind[0]) snprintf(e->kind, sizeof e->kind, "%s", key);
    Ws(e);
    if (e->i >= e->n || e->s[e->i] != ':') return false;
    e->i++;
    Ws(e);
    if (!Value(e, depth + 1)) return false;
    e->plen = saved;
    e->path[e->plen] = 0;
    Ws(e);
    if (e->i < e->n && e->s[e->i] == ',') { e->i++; continue; }
    if (e->i < e->n && e->s[e->i] == '}') { e->i++; return true; }
    return false;
  }
  return false;
}

static bool Value(Ev *e, int depth) {
  if (depth > 64 || e->i >= e->n) return false;
  char c = e->s[e->i];
  if (c == '{') return Object(e, depth);
  if (c == '[') {
    /* arrays (exec's arguments) are read past, never kept: the path gets no index, so nothing in one matches a kept field */
    size_t saved = e->plen;
    if (e->plen + 3 < sizeof e->path) { memcpy(e->path + e->plen, "[]", 3); e->plen += 2; }
    e->i++;
    Ws(e);
    if (e->i < e->n && e->s[e->i] == ']') { e->i++; e->plen = saved; e->path[saved] = 0; return true; }
    while (e->i < e->n) {
      Ws(e);
      if (!Value(e, depth + 1)) return false;
      Ws(e);
      if (e->i < e->n && e->s[e->i] == ',') { e->i++; continue; }
      if (e->i < e->n && e->s[e->i] == ']') { e->i++; e->plen = saved; e->path[saved] = 0; return true; }
      return false;
    }
    return false;
  }
  if (c == '"') {
    static char buf[8192];
    size_t len;
    if (!Str(e, buf, sizeof buf, &len)) return false;
    Keep(e, buf, len, true);
    return true;
  }
  size_t st = e->i;
  while (e->i < e->n && e->s[e->i] != ',' && e->s[e->i] != '}' && e->s[e->i] != ']' && e->s[e->i] != ' ') e->i++;
  if (e->i == st) return false;
  Keep(e, e->s + st, e->i - st, false);
  return true;
}

static void Clear(Ev *e) {
  free(e->image); free(e->cimage); free(e->ximage); free(e->file);
}

/* ---------- events ---------- */

/* ,"session":"S" for an orphan's reads, nothing for the rest */
static void SessionField(char *dst, size_t cap, const char *session) {
  dst[0] = 0;
  if (!session[0]) return;
  char e[SESSION_MAX * 2 + 1];
  Esc(e, sizeof e, session);
  snprintf(dst, cap, ",\"session\":\"%s\"", e);
}

/* w7351: an over-cap read, counted under its folder */
static void CountOver(const Entry *t, const char *image, const char *path) {
  const char *slash = strrchr(path, '/');
  size_t dl = slash ? (slash == path ? 1 : (size_t)(slash - path)) : strlen(path);
  Over *o = NULL;
  for (int i = 0; i < OverN && !o; i++) {
    Over *c = &Overs[i];
    if (c->root == t->root && c->root_at == t->root_at && strcmp(c->session, t->session) == 0 && strcmp(c->image, image) == 0 && strlen(c->dir) == dl && strncmp(c->dir, path, dl) == 0) o = c;
  }
  if (!o) {
    if (OverN >= OVER_KEYS) { Dropped++; return; }
    /* out of memory (w7362): the read is only dropped, never a key with a NULL the minute's print would read */
    char *img = strdup(image), *dir = strndup(path, dl), *sample = strdup(path);
    if (!img || !dir || !sample) { free(img); free(dir); free(sample); Dropped++; return; }
    o = &Overs[OverN++];
    o->root = t->root;
    o->root_at = t->root_at;
    snprintf(o->session, sizeof o->session, "%s", t->session);
    o->image = img;
    o->dir = dir;
    o->sample = sample;
    o->n = 0;
  }
  o->n++;
  Counted++;
}

static void OnOpen(Ev *e) {
  FileEvents++;
  Entry *t = Own((pid_t)e->pid, e->start);
  if (!t || t->is_root || !e->file) return; /* a host's own opens are not counted */
  const char *p = Canon(e->file);
  if (Allowed(p)) return;
  const char *image = e->image ? e->image : t->image;
  uint64_t h = Hash(t->root, image, p);
  /* once an hour before the cap, so a path past it is counted once, like a said one (w7351) */
  if (SeenBefore(h)) return;
  if (ThisMinute >= MAX_PER_MINUTE) { CountOver(t, image, p); return; }
  ThisMinute++;
  Reported++;
  char ei[2048], ep[8192], es[SESSION_MAX * 2 + 16] = "";
  Esc(ei, sizeof ei, image);
  Esc(ep, sizeof ep, p);
  SessionField(es, sizeof es, t->session);
  Sayf("{\"event\":\"read\",\"root\":%d,\"rootAt\":%lld%s,\"pid\":%lld,\"image\":\"%s\",\"path\":\"%s\"}", t->root, (long long)t->root_at, es, e->pid, ei, ep);
}

static void OnLine(const char *line, size_t n) {
  Ev e;
  memset(&e, 0, sizeof e);
  e.s = line;
  e.n = n;
  e.pid = e.ruid = e.euid = e.cpid = e.cruid = e.ceuid = e.xeuid = e.seq = -1;
  e.start = e.cstart = -1;
  Ws(&e);
  if (e.i >= e.n || e.s[e.i] != '{' || !Object(&e, 0) || e.pid < 0) { Unparsed++; Clear(&e); return; }
  if (e.seq >= 0) {
    if (LastSeq >= 0 && e.seq > LastSeq + 1) Lost += e.seq - LastSeq - 1;
    if (e.seq > LastSeq) LastSeq = e.seq;
  }
  if (strcmp(e.kind, "open") == 0) OnOpen(&e);
  else if (strcmp(e.kind, "fork") == 0) {
    ProcEvents++;
    Entry *t = Own((pid_t)e.pid, e.start);
    /* followed only when the child is the daemon's account's and started at or after its parent */
    if (t && e.cpid > 0 && e.cruid == (long long)Uid && (e.ceuid < 0 || e.ceuid == (long long)Uid) && e.cstart >= t->start_us) Track((pid_t)e.cpid, e.cstart, t->root, t->root_at, false, e.cimage ? e.cimage : t->image, t->session);
  } else if (strcmp(e.kind, "exec") == 0) {
    ProcEvents++;
    Entry *t = Own((pid_t)e.pid, e.start);
    if (t) {
      /* a set-uid program (sudo) is another account's process from here on: not followed (lothsahn's L2 rule, w7029 N1) */
      if (e.xeuid >= 0 && e.xeuid != (long long)Uid && !t->is_root) Drop((pid_t)e.pid);
      else if (e.ximage) { free(t->image); t->image = strdup(e.ximage); }
    }
  } else if (strcmp(e.kind, "exit") == 0) {
    ProcEvents++;
    if (Own((pid_t)e.pid, e.start)) Drop((pid_t)e.pid);
  }
  Clear(&e);
}

/* Each minute: a followed pid whose process is gone, or is another process now, is dropped at the second sweep that finds it so
 * (its exit may still be on its way at the first). */
static void Sweep(void) {
  for (int pid = 1; pid < PID_SLOTS; pid++) {
    Entry *t = Get(pid);
    if (!t) continue;
    ProcInfo pi;
    if (Lookup(pid, &pi) && SameStart(pi.start_us, t->start_us)) { t->gone = 0; continue; }
    if (++t->gone >= 2) Drop(pid);
  }
}

static void Stat(void) {
  /* the minute's over lines, before its stat line (w7351) */
  for (int i = 0; i < OverN; i++) {
    Over *o = &Overs[i];
    char ei[2048], ed[4096], ep[4096], es[SESSION_MAX * 2 + 16];
    Esc(ei, sizeof ei, o->image);
    Esc(ed, sizeof ed, o->dir);
    Esc(ep, sizeof ep, o->sample);
    SessionField(es, sizeof es, o->session);
    Sayf("{\"event\":\"over\",\"root\":%d,\"rootAt\":%lld%s,\"image\":\"%s\",\"dir\":\"%s\",\"n\":%ld,\"sample\":\"%s\"}", o->root, (long long)o->root_at, es, ei, ed, o->n, ep);
  }
  ClearOvers();
  Sayf("{\"event\":\"stat\",\"fileEvents\":%ld,\"procEvents\":%ld,\"tracked\":%d,\"reported\":%ld,\"counted\":%ld,\"dropped\":%ld,\"overflow\":0,\"lost\":%ld,\"unparsed\":%ld}", FileEvents, ProcEvents, TrackedCount, Reported, Counted, Dropped, Lost, Unparsed);
  FileEvents = ProcEvents = Reported = Counted = Dropped = Lost = Unparsed = 0;
  ThisMinute = 0;
}

/* ---------- lines from a stream ---------- */

typedef struct {
  char *b;
  size_t len, cap;
} Buf;

/* Appends what was read and hands each whole line to f; a line over 4 MB is dropped (counted unparsed). */
static void Lines(Buf *b, const char *data, size_t n, void (*f)(char *, size_t)) {
  if (b->len + n + 1 > b->cap) {
    b->cap = (b->len + n + 1) * 2;
    b->b = realloc(b->b, b->cap);
  }
  memcpy(b->b + b->len, data, n);
  b->len += n;
  size_t start = 0;
  for (size_t i = 0; i < b->len; i++) {
    if (b->b[i] != '\n') continue;
    b->b[i] = 0;
    f(b->b + start, i - start);
    start = i + 1;
  }
  memmove(b->b, b->b + start, b->len - start);
  b->len -= start;
  if (b->len > (4u << 20)) { b->len = 0; Unparsed++; }
}

static void EventLine(char *s, size_t n) { OnLine(s, n); }
static void CommandLine(char *s, size_t n) { (void)n; Command(s); }

/* ---------- eslogger ---------- */

static pid_t EsPid;
static int EsOut = -1, EsErr = -1;
static char EsWhy[400];

typedef int (*DisclaimFn)(posix_spawnattr_t *, bool);

/* eslogger, its responsibility disclaimed (so TCC asks Full Disk Access of eslogger itself, as eslogger(1) says a launch daemon
 * needs, not of this helper, whose path changes with each build), in a process group of its own, with an environment of none of
 * the client's. */
static bool StartEslogger(void) {
  int out[2], err[2];
  if (pipe(out) || pipe(err)) { snprintf(EsWhy, sizeof EsWhy, "pipe: %s", strerror(errno)); return false; }
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_adddup2(&fa, out[1], 1);
  posix_spawn_file_actions_adddup2(&fa, err[1], 2);
  posix_spawnattr_t at;
  posix_spawnattr_init(&at);
  posix_spawnattr_setflags(&at, POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETSIGDEF);
  posix_spawnattr_setpgroup(&at, 0);
  sigset_t all;
  sigfillset(&all);
  posix_spawnattr_setsigdefault(&at, &all);
  DisclaimFn disclaim = (DisclaimFn)dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim");
  if (disclaim) disclaim(&at, true);
  char *argv[] = {ESLOGGER, "fork", "exec", "exit", "open", NULL};
  char *envp[] = {"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=C", NULL};
  int rc = posix_spawn(&EsPid, ESLOGGER, &fa, &at, argv, envp);
  posix_spawn_file_actions_destroy(&fa);
  posix_spawnattr_destroy(&at);
  close(out[1]);
  close(err[1]);
  if (rc) { snprintf(EsWhy, sizeof EsWhy, "could not start %s: %s", ESLOGGER, strerror(rc)); close(out[0]); close(err[0]); EsPid = 0; return false; }
  EsOut = out[0];
  EsErr = err[0];
  fcntl(EsOut, F_SETFD, FD_CLOEXEC);
  fcntl(EsErr, F_SETFD, FD_CLOEXEC);
  EsWhy[0] = 0;
  return true;
}

static void StopEslogger(void) {
  if (EsPid > 0) {
    kill(EsPid, SIGTERM);
    for (int i = 0; i < 50; i++) {
      if (waitpid(EsPid, NULL, WNOHANG) == EsPid) { EsPid = 0; break; }
      usleep(100000);
    }
    if (EsPid > 0) { kill(EsPid, SIGKILL); waitpid(EsPid, NULL, 0); }
  }
  EsPid = 0;
  if (EsOut >= 0) close(EsOut);
  if (EsErr >= 0) close(EsErr);
  EsOut = EsErr = -1;
}

/* ---------- who may be the client ---------- */

/* A peer as its audit token says: the token is fixed when it connects, and its pid version tells a pid handed out again. */
typedef struct {
  uid_t euid;
  pid_t pid;
  int pidversion;
  bool hasToken;
  audit_token_t token;
} PeerId;

static const char *Label = ""; /* the daemon's LaunchAgent label */

/* A launchd label as machineDeploy.ts macLabel allows it. */
static bool LabelOk(const char *l) {
  size_t n = strlen(l);
  if (n == 0 || n > 128) return false;
  for (size_t i = 0; i < n; i++) {
    char c = l[i];
    bool an = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
    if (!an && (i == 0 || (c != '.' && c != '-'))) return false;
  }
  return true;
}

/* `launchctl print`'s own pid line: a tab, "pid = ", the number (its first level; nested blocks are indented further). */
static pid_t ParseJobPid(const char *text) {
  for (const char *p = text; p && *p;) {
    if (strncmp(p, "\tpid = ", 7) == 0) {
      char *e;
      long v = strtol(p + 7, &e, 10);
      if (v > 0 && v < PID_SLOTS && (*e == '\n' || *e == 0)) return (pid_t)v;
    }
    p = strchr(p, '\n');
    if (p) p++;
  }
  return 0;
}

/* The pid launchd runs the daemon's job as, in the account's gui domain, else its user domain; 0 when none runs. Read by
 * /bin/launchctl with an empty environment and only its stdout open; given up after 5 s. */
static pid_t RealDaemonPid(void) {
  const char *domains[2] = {"gui", "user"};
  for (int d = 0; d < 2; d++) {
    char target[300];
    snprintf(target, sizeof target, "%s/%u/%s", domains[d], (unsigned)Uid, Label);
    int pp[2];
    if (pipe(pp) != 0) return 0;
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_adddup2(&fa, pp[1], 1);
    posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
    posix_spawnattr_t at;
    posix_spawnattr_init(&at);
    posix_spawnattr_setflags(&at, POSIX_SPAWN_CLOEXEC_DEFAULT);
    char *argv[] = {"/bin/launchctl", "print", target, NULL};
    char *envp[] = {"PATH=/usr/bin:/bin:/usr/sbin:/sbin", NULL};
    pid_t c = 0;
    int rc = posix_spawn(&c, "/bin/launchctl", &fa, &at, argv, envp);
    posix_spawn_file_actions_destroy(&fa);
    posix_spawnattr_destroy(&at);
    close(pp[1]);
    if (rc != 0) { close(pp[0]); return 0; }
    static char buf[65536];
    size_t len = 0;
    int64_t until = NowMs() + 5000;
    for (;;) {
      int64_t left = until - NowMs();
      if (left <= 0) break;
      struct pollfd f = {pp[0], POLLIN, 0};
      int r = poll(&f, 1, (int)left);
      if (r < 0 && errno == EINTR) continue;
      if (r <= 0) break;
      ssize_t n = read(pp[0], buf + len, sizeof buf - 1 - len);
      if (n < 0 && errno == EINTR) continue;
      if (n <= 0) break;
      len += (size_t)n;
      if (len >= sizeof buf - 1) break;
    }
    buf[len] = 0;
    close(pp[0]);
    int st = 0;
    if (waitpid(c, &st, WNOHANG) == 0) { kill(c, SIGKILL); waitpid(c, &st, 0); }
    pid_t pid = WIFEXITED(st) && WEXITSTATUS(st) == 0 ? ParseJobPid(buf) : 0;
    if (pid > 0) return pid;
  }
  return 0;
}

/* A live process's own audit token (root may read any task's name port). */
static bool RealLiveId(pid_t pid, PeerId *out) {
  mach_port_name_t tn = MACH_PORT_NULL;
  if (task_name_for_pid(mach_task_self(), pid, &tn) != KERN_SUCCESS) return false;
  audit_token_t t;
  mach_msg_type_number_t n = TASK_AUDIT_TOKEN_COUNT;
  kern_return_t kr = task_info(tn, TASK_AUDIT_TOKEN, (task_info_t)&t, &n);
  mach_port_deallocate(mach_task_self(), tn);
  if (kr != KERN_SUCCESS) return false;
  out->euid = audit_token_to_euid(t);
  out->pid = audit_token_to_pid(t);
  out->pidversion = audit_token_to_pidversion(t);
  out->hasToken = true;
  out->token = t;
  return true;
}

/* Sandboxed, by the connection's own token where libsystem_sandbox has the call (no pid to be handed out again). */
static bool RealPeerSandboxed(const PeerId *p) {
  typedef int (*ByToken)(audit_token_t, const char *, int, ...);
  static ByToken f;
  static bool looked;
  if (!looked) { f = (ByToken)dlsym(RTLD_DEFAULT, "sandbox_check_by_audit_token"); looked = true; }
  if (f && p->hasToken) return f(p->token, NULL, 0) > 0;
  return Sandboxed(p->pid);
}

static pid_t (*DaemonPid)(void) = RealDaemonPid;
static bool (*LiveId)(pid_t, PeerId *) = RealLiveId;
static bool (*PeerSandboxed)(const PeerId *) = RealPeerSandboxed;

/* The daemon's process, its pid and pid version, read again at most every 10 s, so a loop of refused connects costs no
 * launchctl per connect. The identity is cached, not the pid alone, so a pid handed out again is no match (review w7113 N1). */
static PeerId CachedDaemon;
static int64_t CachedAt = -1000000;

/* Why a peer may not be served, or NULL. It must be the daemon's process itself: the account's uid, the pid launchd runs the
 * daemon's job as, that process's own pid version, and no sandbox (review w7103 F1, F3). */
static const char *PeerVerdict(uid_t sockUid, const PeerId *p) {
  static char why[200];
  if (sockUid != Uid || p->euid != Uid) return "another account than the daemon's";
  int64_t now = NowMs();
  bool same = CachedDaemon.pid > 0 && p->pid == CachedDaemon.pid && p->pidversion == CachedDaemon.pidversion;
  if (!same && now - CachedAt >= 10000) {
    CachedAt = now;
    memset(&CachedDaemon, 0, sizeof CachedDaemon);
    pid_t d = DaemonPid();
    PeerId id;
    if (d > 0 && LiveId(d, &id) && id.pid == d) CachedDaemon = id;
  }
  if (CachedDaemon.pid <= 0) {
    snprintf(why, sizeof why, "the daemon's job %s runs no process now", Label);
    return why;
  }
  if (p->pid != CachedDaemon.pid || p->pidversion != CachedDaemon.pidversion) {
    snprintf(why, sizeof why, "not the daemon (launchd runs %s as pid %d)", Label, (int)CachedDaemon.pid);
    return why;
  }
  PeerId live;
  if (!LiveId(p->pid, &live)) return "the daemon's process could not be read";
  if (live.pid != p->pid || live.pidversion != p->pidversion) return "its pid is the daemon's, but it is another process";
  if (PeerSandboxed(p)) return "a sandboxed process";
  return NULL;
}

static const char *PeerRefused(int fd, pid_t *peerPid) {
  uid_t u;
  gid_t g;
  if (getpeereid(fd, &u, &g) != 0) return "its uid could not be read";
  if (u != Uid) return "another account than the daemon's";
  audit_token_t t;
  socklen_t len = sizeof t;
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &t, &len) != 0 || len != sizeof t) return "its audit token could not be read";
  PeerId p = {audit_token_to_euid(t), audit_token_to_pid(t), audit_token_to_pidversion(t), true, t};
  *peerPid = p.pid;
  return PeerVerdict(u, &p);
}

/* ---------- serve ---------- */

/* Every folder from / down to the socket's is root's, no link, and writable by nobody else: else no other account's file could
 * be told from this helper's. */
static const char *UnsafeDir(const char *sock) {
  char dir[PATH_MAX];
  snprintf(dir, sizeof dir, "%s", sock);
  char *slash = strrchr(dir, '/');
  if (!slash || slash == dir) return "the socket must be in a folder";
  *slash = 0;
  char part[PATH_MAX] = "";
  const char *p = dir;
  for (;;) {
    const char *q = strchr(p + 1, '/');
    size_t n = q ? (size_t)(q - dir) : strlen(dir);
    memcpy(part, dir, n);
    part[n] = 0;
    struct stat st;
    if (lstat(n ? part : "/", &st) != 0) return "a folder above the socket is missing";
    if (S_ISLNK(st.st_mode) || !S_ISDIR(st.st_mode)) return "a folder above the socket is a link or no folder";
    if (st.st_uid != 0 || (st.st_mode & (S_IWGRP | S_IWOTH))) return "a folder above the socket is not root's alone";
    if (!q) break;
    p = q;
  }
  return NULL;
}

static int64_t RefusedLogAt = -1000000;
static unsigned RefusedQuiet;
static volatile sig_atomic_t Quit;
static void OnTerm(int s) { (void)s; Quit = 1; }

static int Serve(const char *sockPath, const char *events) {
  bool local = sockPath == NULL;
  signal(SIGPIPE, SIG_IGN);
  signal(SIGTERM, OnTerm);
  signal(SIGINT, OnTerm);
  int lfd = -1;
  if (!local) {
    if (geteuid() != 0) { Log("--serve runs as root (the LaunchDaemon)"); return 1; }
    const char *why = UnsafeDir(sockPath);
    if (why) { Log("not serving %s: %s", sockPath, why); return 1; }
    if (strlen(sockPath) >= sizeof(((struct sockaddr_un *)0)->sun_path)) { Log("socket path too long"); return 1; }
    struct stat st;
    if (lstat(sockPath, &st) == 0) {
      if (!S_ISSOCK(st.st_mode)) { Log("%s is there and is no socket", sockPath); return 1; }
      unlink(sockPath);
    }
    lfd = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    snprintf(a.sun_path, sizeof a.sun_path, "%s", sockPath);
    mode_t old = umask(0111);
    if (bind(lfd, (struct sockaddr *)&a, sizeof a) != 0) { umask(old); Log("bind %s: %s", sockPath, strerror(errno)); return 1; }
    umask(old);
    /* the file lets any account connect; this helper serves only the daemon's uid, read from the connection itself */
    chmod(sockPath, 0666);
    if (listen(lfd, 4) != 0) { Log("listen: %s", strerror(errno)); return 1; }
    fcntl(lfd, F_SETFD, FD_CLOEXEC);
    Log("serving %s for uid %d, the daemon's job %s", sockPath, (int)Uid, Label);
  }
  int cfd = local ? 0 : -1;
  Buf cb = {0}, eb = {0};
  int64_t lastMinute = NowMs(), lastHour = NowMs();
  int evfd = -1;
  if (local) {
    Out = 1;
    ResetState();
    Say("{\"event\":\"hello\",\"protocol\":1}");
    if (events) evfd = open(events, O_RDONLY);
    if (evfd < 0) { Sayf("{\"event\":\"error\",\"why\":\"FFREADLOG_EVENTS: %s\"}", strerror(errno)); return 1; }
    Say("{\"event\":\"ready\"}");
  }
  while (!Quit) {
    struct pollfd fds[4];
    int nf = 0, il = -1, ic = -1, ie = -1, ir = -1;
    if (lfd >= 0) { fds[nf].fd = lfd; fds[nf].events = POLLIN; il = nf++; }
    if (cfd >= 0) { fds[nf].fd = cfd; fds[nf].events = POLLIN; ic = nf++; }
    int src = local ? evfd : EsOut;
    if (src >= 0) { fds[nf].fd = src; fds[nf].events = POLLIN; ie = nf++; }
    if (!local && EsErr >= 0) { fds[nf].fd = EsErr; fds[nf].events = POLLIN; ir = nf++; }
    int r = poll(fds, (nfds_t)nf, 1000);
    if (r < 0 && errno != EINTR) break;
    int64_t now = NowMs();
    if (cfd >= 0 && now - lastMinute >= 60000) { lastMinute = now; Stat(); Sweep(); }
    if (cfd >= 0 && now - lastHour >= 3600000) { lastHour = now; memset(Seen, 0, SeenSlots * sizeof(uint64_t)); SeenN = 0; RefusedN = 0; }
    if (!local && cfd >= 0 && OutBroken) {
      /* the daemon stopped reading for 5 s, or went: close it rather than go on after half a line (review w7103 F4) */
      Log("client closed: a write to it failed or timed out");
      StopEslogger();
      close(cfd);
      cfd = -1;
      Out = -1;
      OutBroken = false;
      ResetState();
      continue;
    }
    if (r <= 0) continue;
    if (il >= 0 && (fds[il].revents & POLLIN)) {
      int fd = accept(lfd, NULL, NULL);
      if (fd >= 0) {
        fcntl(fd, F_SETFD, FD_CLOEXEC);
        int one = 1;
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
        pid_t peer = 0;
        const char *why = cfd >= 0 ? "another client holds the read log" : PeerRefused(fd, &peer);
        if (why) {
          /* one line a minute, with a count, whatever a connect loop does (review w7103 F2) */
          if (now - RefusedLogAt >= 60000) {
            Log("refused a client (pid %d): %s%s", (int)peer, why, RefusedQuiet ? " (and more refused since the last line)" : "");
            RefusedLogAt = now;
            RefusedQuiet = 0;
          } else RefusedQuiet++;
          char line[400], w[300];
          Esc(w, sizeof w, why);
          int n = snprintf(line, sizeof line, "{\"event\":\"refused\",\"why\":\"%s\"}\n", w);
          if (n > 0) (void)send(fd, line, (size_t)n < sizeof line ? (size_t)n : sizeof line - 1, MSG_DONTWAIT);
          close(fd);
        } else {
          struct timeval tv = {5, 0};
          setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
          cfd = fd;
          Out = cfd;
          OutBroken = false;
          ResetState();
          cb.len = eb.len = 0;
          lastMinute = lastHour = now;
          Log("client pid %d", (int)peer);
          Say("{\"event\":\"hello\",\"protocol\":1}");
          if (!StartEslogger()) {
            char w[800];
            Esc(w, sizeof w, EsWhy);
            Sayf("{\"event\":\"error\",\"why\":\"%s\"}", w);
            close(cfd);
            cfd = -1;
            Out = -1;
          } else Say("{\"event\":\"ready\"}");
        }
      }
    }
    if (ic >= 0 && (fds[ic].revents & (POLLIN | POLLHUP | POLLERR))) {
      char b[65536];
      ssize_t n = read(cfd, b, sizeof b);
      if (n > 0) Lines(&cb, b, (size_t)n, CommandLine);
      else if (n == 0 || (errno != EINTR && errno != EAGAIN)) {
        /* the client went: no Endpoint Security client runs without one */
        if (local) break;
        Log("client gone");
        StopEslogger();
        close(cfd);
        cfd = -1;
        Out = -1;
        ResetState();
        continue;
      }
    }
    if (ir >= 0 && (fds[ir].revents & (POLLIN | POLLHUP))) {
      char b[400];
      ssize_t n = read(EsErr, b, sizeof b - 1);
      if (n > 0) {
        b[n] = 0;
        size_t L = strlen(EsWhy);
        snprintf(EsWhy + L, sizeof EsWhy - L, "%s", b);
        if (strlen(EsWhy) > 300) memmove(EsWhy, EsWhy + strlen(EsWhy) - 300, 301);
      }
    }
    if (ie >= 0 && (fds[ie].revents & (POLLIN | POLLHUP | POLLERR))) {
      char b[262144];
      ssize_t n = read(src, b, sizeof b);
      if (n > 0) Lines(&eb, b, (size_t)n, EventLine);
      else if (n == 0 || errno != EINTR) {
        if (local) { close(evfd); evfd = -1; Stat(); continue; }
        /* eslogger ended: what it said goes to the client, which tries again later */
        int status = 0;
        if (EsPid > 0 && waitpid(EsPid, &status, 0) == EsPid) EsPid = 0;
        if (EsErr >= 0) { char t[400]; ssize_t m = read(EsErr, t, sizeof t - 1); if (m > 0) { t[m] = 0; size_t L = strlen(EsWhy); snprintf(EsWhy + L, sizeof EsWhy - L, "%s", t); } }
        for (char *c = EsWhy; *c; c++) if (*c == '\n' || *c == '\r') *c = ' ';
        char why[900];
        char w[700];
        Esc(w, sizeof w, EsWhy[0] ? EsWhy : "no reason given");
        snprintf(why, sizeof why, "eslogger ended (%s%s)", w, strstr(EsWhy, "PERMITTED") || strstr(EsWhy, "TCC") ? ": /usr/bin/eslogger needs Full Disk Access (System Settings, Privacy & Security, Full Disk Access)" : "");
        Sayf("{\"event\":\"error\",\"why\":\"%s\"}", why);
        Log("%s", why);
        StopEslogger();
        if (cfd >= 0) close(cfd);
        cfd = -1;
        Out = -1;
        ResetState();
      }
    }
  }
  StopEslogger();
  if (lfd >= 0) { close(lfd); unlink(sockPath); }
  return 0;
}

/* ---------- selftest ---------- */

typedef struct {
  pid_t pid, ppid;
  int64_t start_us;
  uid_t uid;
  bool sandboxed, session;
  const char *image;
  const char *sessionValue; /* what FF_SESSION_ID holds, when session */
} FakeProc;

static FakeProc Fake[32];
static int FakeN;
static int64_t FakeNow;

static FakeProc *FakeGet(pid_t pid) {
  for (int i = 0; i < FakeN; i++) if (Fake[i].pid == pid) return &Fake[i];
  return NULL;
}
static bool FakeLookup(pid_t pid, ProcInfo *p) {
  FakeProc *f = FakeGet(pid);
  if (!f) return false;
  p->start_us = f->start_us;
  p->ruid = p->uid = f->uid;
  p->ppid = f->ppid;
  return true;
}
static int FakeAll(pid_t **out) {
  *out = malloc(sizeof(pid_t) * 32);
  for (int i = 0; i < FakeN; i++) (*out)[i] = Fake[i].pid;
  return FakeN;
}
static bool FakeSession(pid_t pid, char *value, size_t cap) {
  FakeProc *f = FakeGet(pid);
  if (!f || !f->session) return false;
  snprintf(value, cap, "%s", f->sessionValue ? f->sessionValue : "");
  return true;
}
static bool FakeImage(pid_t pid, char *b, size_t cap) { FakeProc *f = FakeGet(pid); if (!f) return false; snprintf(b, cap, "%s", f->image); return true; }
static bool FakeSandboxed(pid_t pid) { FakeProc *f = FakeGet(pid); return f && f->sandboxed; }
static int64_t FakeNowMs(void) { return FakeNow; }
static void FakeAdd(pid_t pid, pid_t ppid, int64_t start_us, uid_t uid, const char *image) {
  Fake[FakeN++] = (FakeProc){pid, ppid, start_us, uid, false, false, image, NULL};
}
static void FakeGone(pid_t pid) {
  for (int i = 0; i < FakeN; i++) if (Fake[i].pid == pid) { Fake[i] = Fake[--FakeN]; return; }
}

static const char *Iso(int64_t us) {
  static char b[4][40];
  static int k;
  k = (k + 1) & 3;
  time_t t = (time_t)(us / 1000000);
  struct tm tm;
  gmtime_r(&t, &tm);
  char d[32];
  strftime(d, sizeof d, "%Y-%m-%dT%H:%M:%S", &tm);
  snprintf(b[k], sizeof b[k], "%s.%06lldZ", d, (long long)(us % 1000000));
  return b[k];
}

static void Proc(char *o, size_t cap, pid_t pid, int64_t start, uid_t uid, const char *image) {
  snprintf(o, cap, "{\"audit_token\":{\"asid\":1,\"pid\":%d,\"ruid\":%d,\"euid\":%d,\"pidversion\":7},\"ppid\":1,\"start_time\":\"%s\",\"executable\":{\"path\":\"%s\",\"stat\":{\"st_size\":1}},\"signing_id\":\"x\"}", pid, uid, uid, Iso(start), image);
}

static long long Seq;
static void FeedOpen(pid_t pid, int64_t start, uid_t uid, const char *image, const char *file) {
  char p[1024], l[4096];
  Proc(p, sizeof p, pid, start, uid, image);
  snprintf(l, sizeof l, "{\"schema_version\":1,\"event_type\":10,\"process\":%s,\"event\":{\"open\":{\"fflag\":1,\"file\":{\"path\":\"%s\",\"path_truncated\":false}}},\"global_seq_num\":%lld,\"time\":\"x\"}", p, file, ++Seq);
  OnLine(l, strlen(l));
}
static void FeedFork(pid_t pid, int64_t start, uid_t uid, const char *image, pid_t child, int64_t cstart, uid_t cuid) {
  char p[1024], c[1024], l[4096];
  Proc(p, sizeof p, pid, start, uid, image);
  Proc(c, sizeof c, child, cstart, cuid, image);
  snprintf(l, sizeof l, "{\"process\":%s,\"global_seq_num\":%lld,\"event\":{\"fork\":{\"child\":%s}}}", p, ++Seq, c);
  OnLine(l, strlen(l));
}
static void FeedExec(pid_t pid, int64_t start, uid_t uid, const char *image, const char *target, uid_t teuid) {
  char p[1024], t[1024], l[4096];
  Proc(p, sizeof p, pid, start, uid, image);
  Proc(t, sizeof t, pid, start, teuid, target);
  snprintf(l, sizeof l, "{\"event\":{\"exec\":{\"target\":%s,\"args\":[\"%s\",\"--token=secret\",{\"x\":[1,2]}],\"env\":[]}},\"process\":%s,\"global_seq_num\":%lld}", t, target, p, ++Seq);
  OnLine(l, strlen(l));
}
static void FeedExit(pid_t pid, int64_t start, uid_t uid) {
  char p[1024], l[4096];
  Proc(p, sizeof p, pid, start, uid, "/x");
  snprintf(l, sizeof l, "{\"event\":{\"exit\":{\"stat\":0}},\"process\":%s,\"global_seq_num\":%lld}", p, ++Seq);
  OnLine(l, strlen(l));
}

static int Fails;
static void Expect(bool ok, const char *what) {
  if (!ok) { Fails++; fprintf(stderr, "FAIL: %s\n%s\n", what, Captured ? Captured : ""); }
}
static bool Said(const char *needle) { return Captured && strstr(Captured, needle); }
static void Hush(void) { CapLen = 0; Captured[0] = 0; }

static pid_t FakeDaemon;
static int FakeDaemonVersion, FakeDaemonCalls;
static bool FakeSandboxedPeer;
static pid_t FakeDaemonPid(void) { FakeDaemonCalls++; return FakeDaemon; }
static bool FakeLiveId(pid_t pid, PeerId *o) {
  if (pid != FakeDaemon) return false;
  o->euid = 501; o->pid = pid; o->pidversion = FakeDaemonVersion; o->hasToken = false;
  return true;
}
static bool FakePeerSandboxed(const PeerId *p) { (void)p; return FakeSandboxedPeer; }

static int SelfTest(void) {
  Lookup = FakeLookup; AllPids = FakeAll; HasSession = FakeSession; Image = FakeImage; Sandboxed = FakeSandboxed; NowMs = FakeNowMs;
  Captured = calloc(1, 1);
  Uid = 501;
  ResetState();
  const int64_t T = 1795984925000000LL; /* microseconds */
  FakeNow = T / 1000 + 60000;
  Command("allow /System/Library");
  Command("allow /Users/me/ffw/");
  Command("exact /Users");
  Command("work /Users/me/ffw");
  /* a host (100), its shell (101, started after it) and an older process (102) that names 100 as its parent */
  FakeAdd(100, 1, T, 501, "/opt/homebrew/bin/node");
  FakeAdd(101, 100, T + 10, 501, "/bin/zsh");
  FakeAdd(102, 100, T - 10, 501, "/bin/old");
  FakeAdd(103, 100, T + 20, 0, "/usr/bin/sudo");
  FakeAdd(300, 1, T, 501, "/Applications/Firefox.app/x");
  char line[64];
  snprintf(line, sizeof line, "roots 100:%lld 999:%lld 300", (long long)(T / 1000), (long long)(T / 1000));
  Command(line);
  Expect(Get(100) && Get(100)->is_root, "the host is followed");
  Expect(Get(101) != NULL, "its child is followed");
  Expect(Get(102) == NULL, "an older process naming the host as its parent is not");
  Expect(Get(103) == NULL, "a child of another account is not (w7029 N1)");
  Expect(Said("\"root\":\"999\",\"why\":\"no such process\""), "a dead root is refused");
  Expect(Said("\"root\":\"300\",\"why\":\"no start time given\""), "a root with no start time is refused");
  Hush();
  /* a root whose process started long before its host record (its pid since given to another program) */
  snprintf(line, sizeof line, "roots 100:%lld 300:%lld", (long long)(T / 1000), (long long)(T / 1000 + 600000));
  Command(line);
  Expect(Said("\"root\":\"300\",\"why\":\"its process started at another time than its host\""), "a reused host pid is refused");
  Expect(Get(300) == NULL, "and not followed");
  Hush();
  /* opens */
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users/me/secret.txt");
  Expect(Said("\"pid\":101,\"image\":\"/bin/zsh\",\"path\":\"/Users/me/secret.txt\""), "an open outside the allowlist is reported");
  Expect(Said("\"root\":100,\"rootAt\":1795984925000"), "with its host by pid and start time");
  Hush();
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users/me/secret.txt");
  Expect(!Said("read"), "the same open is said once");
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/System/Library/Fonts/x.ttf");
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users/me/ffw/sandboxes/a");
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/System/Volumes/Data/Users/me/ffw/b");
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users");
  Expect(!Said("read"), "allowed paths, the work folder by its Data-volume path and an exact entry are not reported");
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/System/Volumes/Data/Users/me/.ssh/id");
  Expect(Said("\"path\":\"/Users/me/.ssh/id\""), "a Data-volume path is reported by its usual path");
  Hush();
  FeedOpen(100, T, 501, "/opt/homebrew/bin/node", "/Users/me/x");
  Expect(!Said("read"), "the host's own opens are not counted");
  FeedOpen(300, T, 501, "/Applications/Firefox.app/x", "/Users/me/x");
  Expect(!Said("read"), "an unfollowed process is not reported");
  FeedOpen(101, T + 999999, 501, "/bin/zsh", "/Users/me/y");
  Expect(!Said("read"), "another process on a followed pid (another start time) is not reported");
  /* fork, exec, exit */
  FeedFork(101, T + 10, 501, "/bin/zsh", 110, T + 100, 501);
  Expect(Get(110) && Get(110)->root == 100, "a forked child is followed under its host");
  FeedFork(101, T + 10, 501, "/bin/zsh", 111, T + 100, 0);
  Expect(Get(111) == NULL, "a child of another account is not followed");
  FeedFork(300, T, 501, "/x", 112, T + 100, 501);
  Expect(Get(112) == NULL, "a child of an unfollowed process is not followed");
  FeedExec(110, T + 100, 501, "/bin/zsh", "/usr/bin/git", 501);
  Expect(Get(110) && strcmp(Get(110)->image, "/usr/bin/git") == 0, "an exec names the new program");
  FeedOpen(110, T + 100, 501, "/bin/zsh", "/Users/me/.gitconfig");
  Expect(Said("\"pid\":110,\"image\":\"/bin/zsh\""), "the event's own program is named");
  Expect(!Said("secret"), "exec arguments are never said");
  Hush();
  FeedExec(110, T + 100, 501, "/usr/bin/git", "/usr/bin/sudo", 0);
  Expect(Get(110) == NULL, "a set-uid exec (another account's from there) is no longer followed");
  FeedFork(101, T + 10, 501, "/bin/zsh", 120, T + 200, 501);
  FeedExit(120, T + 50000, 501);
  Expect(Get(120) != NULL, "an exit of another process on the pid drops nothing");
  FeedExit(120, T + 200, 501);
  Expect(Get(120) == NULL, "its own exit drops it");
  /* a lost exit, then the pid given to a person's program: the sweep drops it at its second look, and the new process's opens
   * are never reported meanwhile */
  FeedFork(101, T + 10, 501, "/bin/zsh", 130, T + 300, 501);
  FakeAdd(130, 1, T + 5000000, 501, "/Applications/Slack.app/x");
  FeedOpen(130, T + 5000000, 501, "/Applications/Slack.app/x", "/Users/me/slack");
  Expect(!Said("slack"), "a reused pid's opens are not reported");
  Sweep();
  Expect(Get(130) != NULL, "the first sweep keeps it (its exit may be on its way)");
  Sweep();
  Expect(Get(130) == NULL, "the second sweep drops it");
  /* lost events */
  Hush();
  Seq += 5;
  FeedOpen(300, T, 501, "/x", "/y");
  Stat();
  Expect(Said("\"lost\":5"), "a gap in global_seq_num counts as lost");
  Expect(Said("\"tracked\":2"), "host and shell still followed");
  /* the cap: past MAX_PER_MINUTE a minute only counts */
  Hush();
  for (int i = 0; i < MAX_PER_MINUTE + 5; i++) {
    char f[64];
    snprintf(f, sizeof f, "/Users/me/f%d", i);
    FeedOpen(101, T + 10, 501, "/bin/zsh", f);
  }
  Stat();
  Expect(Said("\"reported\":600,\"counted\":5,\"dropped\":0"), "the minute's cap: past it a read is counted");
  Expect(Said("\"event\":\"over\",\"root\":100,\"rootAt\":1795984925000,\"image\":\"/bin/zsh\",\"dir\":\"/Users/me\",\"n\":5,\"sample\":\"/Users/me/f600\"}"), "past the cap, one over line for its folder (w7351)");
  Expect(strstr(Captured, "\"event\":\"over\"") < strstr(Captured, "\"event\":\"stat\""), "the over lines come before the stat line");
  /* w7351: two reads in one folder are one line (a path asked twice counts once), another folder is its own, the minute
   * starts the cap again, and past OVER_KEYS folders a read is only counted in "dropped" */
  Hush();
  for (int i = 0; i < MAX_PER_MINUTE; i++) {
    char f[64];
    snprintf(f, sizeof f, "/Users/me/g%d", i);
    FeedOpen(101, T + 10, 501, "/bin/zsh", f);
  }
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users/me/flood/1.bin");
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users/me/flood/2.bin");
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users/me/flood/2.bin");
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users/me/other/3.bin");
  Stat();
  Expect(Said("\"dir\":\"/Users/me/flood\",\"n\":2,\"sample\":\"/Users/me/flood/1.bin\""), "two reads in one folder are n 2, the first path the sample");
  Expect(Said("\"dir\":\"/Users/me/other\",\"n\":1,\"sample\":\"/Users/me/other/3.bin\""), "a read in another folder is its own over line");
  Expect(Said("\"reported\":600,\"counted\":3,\"dropped\":0"), "the stat counts the reads past the cap");
  Hush();
  FeedOpen(101, T + 10, 501, "/bin/zsh", "/Users/me/after.bin");
  Stat();
  Expect(Said("\"reported\":1,\"counted\":0") && !Said("\"event\":\"over\""), "the cap starts again with the minute");
  Hush();
  for (int i = 0; i < MAX_PER_MINUTE; i++) {
    char f[64];
    snprintf(f, sizeof f, "/Users/me/h%d", i);
    FeedOpen(101, T + 10, 501, "/bin/zsh", f);
  }
  for (int i = 0; i < OVER_KEYS + 2; i++) {
    char f[64];
    snprintf(f, sizeof f, "/Users/me/d%d/x", i);
    FeedOpen(101, T + 10, 501, "/bin/zsh", f);
  }
  Stat();
  Expect(Said("\"counted\":300,\"dropped\":2"), "past OVER_KEYS folders a read is only counted as dropped");
  /* a malformed line */
  Hush();
  OnLine("{\"process\":{\"audit_token\":{\"pid\":1", 36);
  OnLine("not json", 8);
  Stat();
  Expect(Said("\"unparsed\":2"), "malformed lines are counted");
  /* escapes in a path */
  Hush();
  {
    char p[1024], l[4096];
    Proc(p, sizeof p, 101, T + 10, 501, "/bin/zsh");
    snprintf(l, sizeof l, "{\"process\":%s,\"event\":{\"open\":{\"file\":{\"path\":\"/Users/me/a\\\"b\\u00e9\\\\c\"}}}}", p);
    OnLine(l, strlen(l));
  }
  Expect(Said("\"path\":\"/Users/me/a\\\"b\xc3\xa9\\\\c\""), "a path's escapes are read and written back");
  /* the orphan sweep: a sandboxed process of the account with FF_SESSION_ID, one running from the work folder, and a person's
   * sandboxed app with neither */
  ResetState();
  Command("work /Users/me/ffw");
  FakeN = 0;
  FakeAdd(200, 1, T, 501, "/opt/homebrew/bin/git");
  Fake[FakeN - 1].sandboxed = true;
  Fake[FakeN - 1].session = true;
  Fake[FakeN - 1].sessionValue = "sess-x";
  FakeAdd(201, 1, T, 501, "/Users/me/ffw/players/slot1-0/player/x");
  Fake[FakeN - 1].sandboxed = true;
  FakeAdd(202, 1, T, 501, "/Applications/Signal.app/x");
  Fake[FakeN - 1].sandboxed = true;
  FakeAdd(203, 1, T, 501, "/usr/bin/tool");
  Fake[FakeN - 1].session = true; /* not sandboxed: the orphan rule asks both, as Windows asks Low */
  FakeAdd(204, 200, T + 1, 501, "/bin/cat");
  Command("roots");
  Expect(Get(200) && Get(200)->root == 0, "an orphaned worker tool (FF_SESSION_ID) is followed");
  Expect(Get(201) != NULL, "an orphan running from the work folder is followed");
  Expect(Get(202) == NULL, "a person's sandboxed app is not");
  Expect(Get(203) == NULL, "an unsandboxed process is not taken as an orphan");
  Expect(Get(204) != NULL, "an orphan's child is followed");
  Expect(strcmp(Get(200)->session, "sess-x") == 0 && strcmp(Get(204)->session, "sess-x") == 0, "an orphan carries its FF_SESSION_ID and its child inherits it (w7351)");
  Expect(Get(201)->session[0] == 0, "an orphan with no FF_SESSION_ID names no session");
  FeedOpen(200, T, 501, "/opt/homebrew/bin/git", "/Users/me/orphan.txt");
  FeedOpen(204, T + 1, 501, "/bin/cat", "/Users/me/child.txt");
  Expect(Said("\"root\":0,\"rootAt\":0,\"session\":\"sess-x\",\"pid\":200,"), "an orphan's read line carries its session");
  Expect(Said("\"session\":\"sess-x\",\"pid\":204,"), "and so does its child's");
  Hush();
  FakeAdd(205, 1, T, 501, "/usr/bin/odd");
  Fake[FakeN - 1].sandboxed = true;
  Fake[FakeN - 1].session = true;
  Fake[FakeN - 1].sessionValue = "a b\"c";
  ResetState();
  Command("work /Users/me/ffw");
  Command("roots");
  Expect(Get(205) && Get(205)->session[0] == 0, "an odd FF_SESSION_ID names no session");
  Expect(!SessionOk("") && !SessionOk("a/b") && SessionOk("ab12-cd.e_f") && SessionOk("0123456789012345678901234567890123456789012345678901234567890123") && !SessionOk("01234567890123456789012345678901234567890123456789012345678901234"), "FF_SESSION_ID is 1 to 64 of letters, digits, '.', '_' and '-'");
  /* who may be the client: the ancestry rule (sandboxing and uid are the kernel's answers, not faked here) */
  FakeGone(204);
  FakeN = 0;
  ResetState();
  FakeAdd(50, 1, T, 501, "/opt/homebrew/bin/node"); /* the daemon */
  FakeAdd(51, 50, T + 1, 501, "/x/host");
  Fake[FakeN - 1].session = true;
  {
    /* who may be the client (review w7103 F1, F3): the daemon's own process, by its launchd job and pid version */
    DaemonPid = FakeDaemonPid; LiveId = FakeLiveId; PeerSandboxed = FakePeerSandboxed;
    Label = "com.fffactory.daemon";
    FakeDaemon = 4000; FakeDaemonVersion = 7; FakeDaemonCalls = 0; CachedAt = -1000000;
    PeerId d = {501, 4000, 7, false, {{0}}};
    Expect(PeerVerdict(501, &d) == NULL, "the daemon's own process is served");
    PeerId other = {501, 4001, 1, false, {{0}}};
    const char *w = PeerVerdict(501, &other);
    Expect(w && strstr(w, "not the daemon"), "a process of the same account that is not the daemon's job is refused (an unfenced worker)");
    int calls = FakeDaemonCalls;
    for (int i = 0; i < 50; i++) (void)PeerVerdict(501, &other);
    Expect(FakeDaemonCalls == calls, "a connect loop runs no launchctl per connect");
    PeerId reused = {501, 4000, 6, false, {{0}}};
    Expect(PeerVerdict(501, &reused) != NULL, "the daemon's pid handed out again (another pid version) is refused");
    {
      /* review w7113 N1: the daemon dies, its job runs again as 5000, and 4000 goes to another process; an hour on, that
       * process is still not the daemon */
      int64_t was = FakeNow;
      FakeDaemon = 5000; FakeDaemonVersion = 8;
      FakeNow += 3600000;
      PeerId taken = {501, 4000, 99, false, {{0}}};
      Expect(PeerVerdict(501, &taken) != NULL, "a reused pid read after the cache has aged is refused");
      PeerId again = {501, 5000, 8, false, {{0}}};
      Expect(PeerVerdict(501, &again) == NULL, "the job's new process is served");
      FakeNow = was; FakeDaemon = 4000; FakeDaemonVersion = 7; CachedAt = -1000000;
      memset(&CachedDaemon, 0, sizeof CachedDaemon);
    }
    PeerId root = {0, 4000, 7, false, {{0}}};
    Expect(PeerVerdict(501, &root) != NULL && PeerVerdict(0, &d) != NULL, "another uid is refused");
    FakeSandboxedPeer = true;
    Expect(PeerVerdict(501, &d) != NULL, "a sandboxed daemon pid is refused");
    FakeSandboxedPeer = false;
    FakeDaemon = 0; CachedAt = -1000000;
    Expect(PeerVerdict(501, &d) != NULL, "with no daemon job running, nobody is served");
    Expect(ParseJobPid("gui/501/x = {\n\tactive count = 1\n\tpid = 46210\n\tstate = running\n\t\tpid = 9\n}\n") == 46210, "launchctl print's own pid line");
    Expect(ParseJobPid("gui/501/x = {\n\tstate = not running\n\t\tpid = 9\n}\n") == 0, "no pid line at the job's level is no process");
    Expect(LabelOk("com.fffactory.daemon") && !LabelOk("../x") && !LabelOk("") && !LabelOk("a/b") && !LabelOk(".a"), "labels as macLabel allows");
  }
  Expect(UnsafeDir("/tmp/x.sock") != NULL, "a socket in a folder others can write is refused");
  if (Fails) { fprintf(stderr, "selftest: %d failed\n", Fails); return 1; }
  printf("{\"event\":\"selftest\",\"ok\":true}\n");
  return 0;
}

int main(int argc, char **argv) {
  NowMs = RealNowMs;
  if (argc >= 2 && strcmp(argv[1], "--selftest") == 0) return SelfTest();
  if (argc >= 3 && strcmp(argv[1], "--local") == 0) {
    Uid = (uid_t)strtoul(argv[2], NULL, 10);
    return Serve(NULL, getenv("FFREADLOG_EVENTS"));
  }
  if (argc >= 4 && strcmp(argv[1], "--daemon-pid") == 0) {
    /* what --serve would take as the daemon: the job's pid and that process's pid version (a check, run as anyone) */
    Uid = (uid_t)strtoul(argv[2], NULL, 10);
    if (!LabelOk(argv[3])) return 2;
    Label = argv[3];
    pid_t d = DaemonPid();
    PeerId live = {0, 0, 0, false, {{0}}};
    bool got = d > 0 && LiveId(d, &live);
    printf("{\"pid\":%d,\"token\":%s,\"euid\":%d,\"pidversion\":%d}\n", (int)d, got ? "true" : "false", (int)live.euid, live.pidversion);
    return d > 0 ? 0 : 1;
  }
  if (argc >= 5 && strcmp(argv[1], "--serve") == 0) {
    char *end;
    unsigned long u = strtoul(argv[3], &end, 10);
    if (*end || u == 0) { Log("--serve takes the daemon's uid, not root's"); return 1; }
    if (!LabelOk(argv[4])) { Log("--serve takes the daemon's LaunchAgent label, not \"%s\"", argv[4]); return 1; }
    Uid = (uid_t)u;
    Label = argv[4];
    return Serve(argv[2], NULL);
  }
  fprintf(stderr, "usage: ffreadlog --serve <socket path> <uid> <daemon label> | --selftest | --local <uid>\n");
  return 2;
}
