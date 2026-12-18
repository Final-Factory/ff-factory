# shellcheck shell=bash
# The token vault's host side (docs/vault.md, "Whose tokens", w512). Sourced by fff-vm (fff-vm vault-sync) and by the
# installer's guest step (guest.sh), never run.
#
# lothsahn, 2026-10-06: each person's Claude and GitHub tokens are kept on this host, root only, next to what the
# installer already keeps (decision D2: root here can read the VM anyway). The VM's vault gets them from here:
#   /etc/fff-vm/secrets/people/<user id>/claude-token    one 'claude setup-token' token (sk-ant-oat01-...)
#   /etc/fff-vm/secrets/people/<user id>/claude-tokens/<name>
#                                                        more of them, one token per file (w739: a person's pool; the
#                                                        <name> is 1-16 of a-z 0-9 . _ - and starts with a letter or digit)
#   /etc/fff-vm/secrets/people/<user id>/gemini-tokens/<name>
#                                                        one Antigravity (Gemini) CLI sign-in bundle per file (w9697; <name>
#                                                        is 1-16 of a-z 0-9 . _ - starting with a letter or digit, same slot
#                                                        scheme as claude-tokens/ -> vault-<user>-<name>), with its metadata
#                                                        in <name>.meta (type=gemini, kind=antigravity, share, roles, machines)
#   /etc/fff-vm/secrets/people/<user id>/github-token    one fine-grained GitHub token (github_pat_...)
#   /etc/fff-vm/secrets/people/<user id>/extras/<name>/{value,meta}
#                                                        any other personal entry owned by <user id> (w9741: named GitHub
#                                                        tokens like finalfactory-git-ben, personal env entries with
#                                                        share=owner, gemini API keys, classic GitHub tokens): keeps its VM
#                                                        name and grants. Shared or build/release accounts (e.g. lothsahn-steam,
#                                                        roles=releases or share=anyone env entries) stay in vault-extra/.
#   /etc/fff-vm/secrets/vault.key                        the spare copy of the VM's vault key (kept in step with it)
# Each value goes into the VM only over ssh's stdin, to `fffctl vault put`, and is never on a command line, in a log or in
# the VM's daily backup (fff-backup leaves data/vault.json out; this host is where a rebuilt VM gets them back from).
# The vault entries it makes are named vault-<user> (claude-token), vault-<user>-<name> (each file of claude-tokens/) and
# vault-<user>-github; one whose file is gone is removed. Entries made in the VM (fffctl vault add-claude, w749) are copied
# here first, by vault_pull (the nightly's, and the first step of every sync): a sync never removes an entry that only the VM has. All of a person's Claude entries are their pool: the portal gives
# their runs those tokens only, soonest weekly reset first (docs/vault.md, section 4). Until w748 the names were
# host-<user>-claude, host-<user>-claude-<name> and host-<user>-github: `fffctl vault put` finds such an entry holding the
# same token and renames it (its meters, grants and sessions stay), and the old names are never removed while their file exists.

VAULT_PEOPLE=$FFF_VM_ETC/secrets/people
VAULT_KEY_COPY=$FFF_VM_ETC/secrets/vault.key
# What vault_pull keeps beside the people's files (docs/vault.md, section 12): shared, ownerless, and build/release entries
# (Max's Discord token, lothsahn-steam, ownerless Antigravity sign-ins), one folder per entry: value (0600), meta (its kind
# and grants). Personal owned entries live under $VAULT_PEOPLE/<owner>/extras/<name>/ (w9741), and legacy personal copies here
# are auto-migrated.
VAULT_EXTRA=$FFF_VM_ETC/secrets/vault-extra
# The names the last sync found a file for: an entry in the VM with no file is one whose file was removed here (to be removed in
# the VM) when its name is on this list, and one added in the VM (to be copied here) when it is not.
VAULT_SEEN=$FFF_VM_ETC/secrets/vault-synced
# w9741: names of entries disabled in the VM (kept across vault-sync and across a VM rebuild).
VAULT_DISABLED=$FFF_VM_ETC/secrets/vault-disabled
# w9741: VM deletion tombstones already applied on this host (name<TAB>fingerprint<TAB>at), so re-adding a token on the host
# later with the same value is not undone by an older tombstone.
VAULT_TOMBSTONES=$FFF_VM_ETC/secrets/vault-tombstones

vssh() {
  ssh -i "$FFF_VM_ETC/ssh/id_ed25519" -o UserKnownHostsFile="$FFF_VM_ETC/ssh/known_hosts" -o StrictHostKeyChecking=accept-new \
    -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=6 -o BatchMode=yes -o LogLevel=ERROR "$VM_ADMIN_USER@$NET_VM_IP" "$@"
}

# vault_agy_ok FILE: whether FILE holds one compact Antigravity CLI sign-in bundle (server/vault.ts agyBundleProblem),
# checked without printing its content: <= 48 KB, no whitespace, valid JSON {v:1, files:{path:base64}}, 1-8 files under
# .gemini/ or .config/antigravity/ with no .. or empty segments.
vault_agy_ok() {
  local raw sz
  raw=$(tr -d '\r\n' <"$1")
  sz=${#raw}
  [ "$sz" -ge 16 ] && [ "$sz" -le 49152 ] || return 1
  [[ "$raw" != *[[:space:]]* ]] || return 1
  jq -e '
    type == "object" and .v == 1 and (.files | type == "object")
    and ((.files | length) >= 1 and (.files | length) <= 8)
    and (.files | to_entries | all(
      (.key | test("^(\\.gemini/|\\.config/antigravity/)[A-Za-z0-9._/-]{1,160}$"))
      and (.key | split("/") | all(. != "" and . != "." and . != ".."))
      and (.value | type == "string" and test("^[A-Za-z0-9+/]*={0,2}$"))
    ))
  ' >/dev/null 2>&1 <<<"$raw"
}

# vault_value_ok KIND FILE: whether FILE holds what that kind takes, read without printing it.
vault_value_ok() {
  local v
  case "$1" in
    antigravity) vault_agy_ok "$2"; return ;;
  esac
  v=$(tr -d '[:space:]' <"$2")
  case "$1" in
    claude) [[ "$v" =~ ^sk-ant-oat01-[A-Za-z0-9_-]{40,}$ ]] ;;
    github) [[ "$v" =~ ^github_pat_[A-Za-z0-9_]{30,}$ ]] ;;
    *) return 1 ;;
  esac
}

# vault_put NAME KIND OWNER FILE [SHARE [ROLES [MACHINES [DISABLED]]]]: the value into the vault through ssh's stdin. Prints
# added, rotated, regranted or unchanged. When DISABLED=1, passes --disable so a rebuilt VM restores a disabled entry disabled.
vault_put() {
  local share=${5:-owner} roles=${6:-workers,standing} machines=${7:-*} dis=${8:-0} extra_flag="" out
  [ "$dis" = 1 ] && extra_flag=" --disable"
  # shellcheck disable=SC2029 # every argument is checked by the caller before reaching ssh
  if ! out=$(vssh "sudo fffctl vault put --name $1 --kind $2 --owner $3 --share $share --roles $roles --machines '$machines'$extra_flag --stdin" <"$4" 2>&1); then
    warn "vault: $1: ${out##*vault: }"
    return 1
  fi
  log "vault: ${out%%:*} $1"
}

# vault_list_drop FILE NAME: remove exact line NAME from FILE if FILE exists (0600, atomic).
vault_list_drop() {
  local f=$1 name=$2 st=0
  [ -f "$f" ] || return 0
  grep -qxF -e "$name" "$f" || return 0
  (umask 077 && grep -vxF -e "$name" "$f" >"$f.tmp") || st=$?
  if [ "$st" -le 1 ]; then
    mv -f "$f.tmp" "$f"
  else
    rm -f "$f.tmp"
    return 1
  fi
}

# vault_list_add FILE NAME: add exact line NAME to FILE if not already present (0600, atomic).
vault_list_add() {
  local f=$1 name=$2
  if [ -f "$f" ] && grep -qxF -e "$name" "$f"; then return 0; fi
  (umask 077 && { [ ! -f "$f" ] || cat "$f"; printf '%s\n' "$name"; } >"$f.tmp") && mv -f "$f.tmp" "$f"
}

# vault_tombstone_problems NAME KIND OWNER FP AT: validate one tab-separated line from `fffctl vault export --deleted` (w9741).
vault_tombstone_problems() {
  local bad=()
  [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{0,39}$ ]] || bad+=(name)
  [[ "$2" =~ ^(claude|github|env|gemini|antigravity)$ ]] || bad+=(kind)
  [[ "$3" =~ ^(-|[A-Za-z0-9._-]{1,64})$ ]] || bad+=(owner)
  [[ "$4" =~ ^[0-9a-f]{12}$ ]] || bad+=(fingerprint)
  [[ "$5" =~ ^[0-9T:Z.+-]{10,40}$ ]] || bad+=(at)
  printf '%s' "${bad[*]:-}"
}

# vault_key_copy: keep the spare copy of the VM's vault key in step with it (the one before kept as .prev).
vault_key_copy() {
  local vm host=""
  vm=$(vssh 'sudo sha256sum /etc/fff/vault.key 2>/dev/null' | cut -d' ' -f1) || true
  [ -n "$vm" ] || { warn "vault: the VM has no vault key yet (its guest install makes one)"; return 1; }
  [ ! -f "$VAULT_KEY_COPY" ] || host=$(sha256sum "$VAULT_KEY_COPY" | cut -d' ' -f1)
  [ "$vm" != "$host" ] || return 0
  install -d -m 0700 -o root -g root "$FFF_VM_ETC/secrets"
  (umask 077 && vssh 'sudo cat /etc/fff/vault.key' >"$VAULT_KEY_COPY.tmp")
  [ "$(sha256sum "$VAULT_KEY_COPY.tmp" | cut -d' ' -f1)" = "$vm" ] || { rm -f "$VAULT_KEY_COPY.tmp"; warn "vault: the key copy did not arrive whole"; return 1; }
  [ ! -f "$VAULT_KEY_COPY" ] || mv -f "$VAULT_KEY_COPY" "$VAULT_KEY_COPY.prev"
  mv -f "$VAULT_KEY_COPY.tmp" "$VAULT_KEY_COPY"
  log "vault: the key's spare copy is $VAULT_KEY_COPY (0600)"
}

# vault_fp FILE: the vault's fingerprint of a file's value (the first 12 hex characters of the SHA-256 of the value without its
# whitespace: `fffctl vault list` shows the same). Names a value without showing it.
vault_fp() { tr -d '[:space:]' <"$1" | sha256sum | cut -c1-12; }
# vault_last4 FILE [KIND]: the last four characters of a file's value, the one piece of it a log may carry.
# For antigravity bundles, matches server/vault.ts lastFourOf (last 4 hex chars of the fingerprint).
vault_last4() {
  if [ "${2:-}" = antigravity ]; then vault_fp "$1" | tail -c 4; else tr -d '[:space:]' <"$1" | tail -c 4; fi
}

# vault_shape_problems NAME KIND ENV OWNER SHARE ROLES MACHINES [FP]: the names of the fields of a VM entry (a manifest line, or a
# vault-extra meta) that do not match what a vault entry can be, space-separated; nothing when every one does. Only field NAMES
# are printed, never a value. The kinds and roles are the portal's (server/vault.ts VAULT_KINDS less github-app, which the
# manifest leaves out; VAULT_ROLES): w8078, a Steam build-account entry has role releases (w5551) and was refused here; w9697 adds
# antigravity (Gemini CLI sign-ins). Each pattern still allows only letters, digits and . _ - (and , * in the lists), so a ../,
# a ; or a space is refused.
vault_shape_problems() {
  local bad=() role
  [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{0,39}$ ]] || bad+=(name)
  [[ "$2" =~ ^(claude|github|env|gemini|antigravity)$ ]] || bad+=(kind)
  [[ "$3" =~ ^(-|[A-Z][A-Z0-9_]{1,63})$ ]] || bad+=(env)
  [[ "$4" =~ ^(-|[A-Za-z0-9._-]{1,64})$ ]] || bad+=(owner)
  [[ "$5" =~ ^(owner|anyone)$ ]] || bad+=(share)
  role='(workers|standing|releases)'
  [[ "$6" =~ ^$role(,$role)*$ ]] || bad+=(roles)
  [[ "$7" =~ ^(\*|[a-z0-9][a-z0-9-]*)(,(\*|[a-z0-9][a-z0-9-]*))*$ ]] || bad+=(machines)
  [ $# -lt 8 ] || [[ "$8" =~ ^[0-9a-f]{12}$ ]] || bad+=(fingerprint)
  printf '%s' "${bad[*]:-}"
}

# vault_copy_ok KIND FILE: whether a value that came out of the VM is what its kind takes (read without printing it).
vault_copy_ok() {
  local v
  case "$1" in
    antigravity) vault_agy_ok "$2"; return ;;
  esac
  v=$(tr -d '[:space:]' <"$2")
  case "$1" in
    claude) [[ "$v" =~ ^sk-ant-oat01-[A-Za-z0-9_-]{40,}$ ]] ;;
    github) [[ "$v" =~ ^(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})$ ]] ;;
    env) [ ${#v} -ge 8 ] && [ ${#v} -le 4096 ] ;;
    gemini) [[ "$v" =~ ^AIza[0-9A-Za-z_-]{35}$ ]] ;;
    *) return 1 ;;
  esac
}

# vault_write_gemini_meta FILE SHARE ROLES MACHINES: write the sidecar metadata for a gemini-tokens/<name> file (0600, atomic).
vault_write_gemini_meta() {
  local meta=${1}.meta.tmp
  (umask 077 && printf 'type=gemini\nkind=antigravity\nshare=%s\nroles=%s\nmachines=%s\n' "$2" "$3" "$4" >"$meta")
  chmod 0600 "$meta"
  mv -f "$meta" "${1}.meta"
}

# vault_is_personal_extra KIND OWNER SHARE ROLES: whether a non-standard entry belongs under people/<owner>/extras/
# (personal to one person) vs $VAULT_EXTRA/ (shared or build/release account, even when owner names a person, w9741).
# Build/release credentials (roles containing releases) and shared env/github/gemini entries (share=anyone) stay in vault-extra/.
vault_is_personal_extra() {
  local kind=$1 owner=$2 share=${3:-owner} roles=${4:-workers,standing}
  [ "$owner" != - ] && [[ "$owner" =~ ^[A-Za-z0-9._-]{1,30}$ ]] || return 1
  [[ ",$roles," == *,releases,* ]] && return 1
  if [ "$share" = owner ]; then return 0; fi
  case "$kind" in claude | antigravity) return 0 ;; esac
  return 1
}

# vault_target NAME KIND OWNER [SHARE [ROLES]]: the file on this host that holds a VM entry: the person's claude-token,
# claude-tokens/<n>, gemini-tokens/<name> or github-token (the names vault_sync makes), else
# "person-extra:<people/<owner>/extras/<name>>" for personal entries owned by a person (w9741), else "extra" (shared,
# ownerless, or build/release accounts like lothsahn-steam, kept in $VAULT_EXTRA). The owner's folder is the one that exists
# whatever its case. NAME, KIND and OWNER have been checked by the caller.
vault_target() {
  local name=$1 kind=$2 owner=$3 share=${4:-owner} roles=${5:-workers,standing} lower slot d
  if [ "$owner" != - ] && [[ "$owner" =~ ^[A-Za-z0-9._-]{1,30}$ ]]; then
    lower=$(tr '[:upper:]' '[:lower:]' <<<"$owner")
    for d in "$VAULT_PEOPLE"/*/; do
      [ -d "$d" ] || continue
      [ "$(tr '[:upper:]' '[:lower:]' <<<"$(basename "$d")")" = "$lower" ] && owner=$(basename "$d")
    done
    case "$kind" in
      claude)
        if [ "$name" = "vault-$lower" ]; then echo "$VAULT_PEOPLE/$owner/claude-token"; return; fi
        slot=${name#"vault-$lower-"}
        if [ "$slot" != "$name" ] && [ "$slot" != github ] && [[ "$slot" =~ ^[a-z0-9][a-z0-9._-]{0,15}$ ]]; then echo "$VAULT_PEOPLE/$owner/claude-tokens/$slot"; return; fi
        ;;
      antigravity)
        slot=${name#"vault-$lower-"}
        if [ "$slot" != "$name" ] && [ "$slot" != github ] && [[ "$slot" =~ ^[a-z0-9][a-z0-9._-]{0,15}$ ]]; then echo "$VAULT_PEOPLE/$owner/gemini-tokens/$slot"; return; fi
        ;;
      github) if [ "$name" = "vault-$lower-github" ]; then echo "$VAULT_PEOPLE/$owner/github-token"; return; fi ;;
    esac
    if vault_is_personal_extra "$kind" "$owner" "$share" "$roles"; then
      echo "person-extra:$VAULT_PEOPLE/$owner/extras/$name"
      return
    fi
  fi
  echo extra
}

# vault_dir0700 DIR...: each folder made if missing and 0700 (a person's token folders are root's alone).
vault_dir0700() {
  local d
  for d in "$@"; do
    [ -d "$d" ] || (umask 077 && mkdir "$d")
    chmod 0700 "$d"
  done
}

# vault_fetch NAME KIND FP DEST: one value out of the VM into the new file DEST (0600), checked against the fingerprint the VM
# listed. Root to root over this host's own ssh, into a file: the value is never in an argument, a variable or a log.
vault_fetch() {
  local name=$1 kind=$2 fp=$3 dest=$4
  rm -f "$dest"
  # </dev/null: ssh reads stdin, which here is the list vault_pull is going through.
  if ! (umask 077 && vssh "sudo fffctl vault export $name" </dev/null >"$dest" 2>/dev/null); then
    rm -f "$dest"
    warn "vault: the VM would not export $name (is its portal updated? sudo fff-vm ssh 'sudo fffctl update')"
    return 1
  fi
  if [ "$(vault_fp "$dest")" != "$fp" ]; then
    rm -f "$dest"
    warn "vault: $name did not arrive as listed (the fingerprint differs); nothing kept"
    return 1
  fi
  if ! vault_copy_ok "$kind" "$dest"; then
    rm -f "$dest"
    warn "vault: $name is not what a $kind entry holds; nothing kept (its content is not shown)"
    return 1
  fi
  chmod 0600 "$dest"
}

# vault_pull: every entry that exists in the VM's vault and is missing here, copied to this host, so this host stays the full
# backup and a rebuilt VM gets them back (w749, docs/vault.md section 12). Runs before every sync and in the nightly. Rules:
#   - Claude pool tokens go to people/<owner>/claude-tokens/<n> (claude-token for vault-<owner>), GitHub tokens to github-token,
#     others (env entries, other names) to $VAULT_EXTRA/<name>/{value,meta}.
#   - A person's file is only ever CREATED here, never changed: when the host already has one and the value differs, the HOST
#     file wins (vault_sync then rotates the VM entry to it) and the difference is logged and reported (names, last four
#     characters, fingerprints). An extra is the VM's own: a changed value replaces the copy (the old one kept as value.prev).
#   - An entry whose name the last sync found a file for, and whose file is gone, was removed here on purpose: not copied back.
#   - Entries named host-… (before w748) are the sync's to rename. Disabled ones are copied like the rest.
# Returns 1 when something could not be listed or copied (each said why); 0 otherwise, conflicts included. VAULT_PULL_NEWS gets
# one line per conflict or failure, for the nightly's alert. VAULT_PULL_LISTED is 1 once the VM's list was read, and
# VAULT_PULL_GONE then holds the entries it classed as deleted here on purpose: all vault_sync removes after a copy that failed.
vault_pull() {
  local manifest line name kind env owner share roles machines fp last4 disabled target hostfp l4 tmp meta pdir rc=0 listed=0
  local copied=0 same=0 conflicts=0 skipped=0 gone=0 kept=0 d bad
  VAULT_PULL_NEWS=""
  VAULT_PULL_GONE=()
  VAULT_PULL_LISTED=0
  if [ "${DRY_RUN:-0}" = 1 ]; then log "DRY-RUN would copy the VM's vault entries that are not here into $VAULT_PEOPLE and $VAULT_EXTRA"; return 0; fi
  if [ ! -f "$FFF_VM_ETC/ssh/id_ed25519" ]; then log "vault: no ssh key into the VM yet; nothing copied"; return 0; fi
  if ! manifest=$(vssh 'sudo fffctl vault export --manifest' 2>&1); then
    warn "vault: could not list the VM's vault entries for the copy (is the portal updated there? sudo fff-vm ssh 'sudo fffctl update'): ${manifest##*vault: }"
    VAULT_PULL_NEWS="the VM's vault entries were not copied (it could not list them)"
    return 1
  fi
  # The list was read: the copy's "deleted here on purpose" class (VAULT_PULL_GONE) means something from here on (vault_sync).
  VAULT_PULL_LISTED=1
  vault_dir0700 "$FFF_VM_ETC/secrets"
  tmp=$FFF_VM_ETC/secrets/.pull.$$
  while IFS= read -r line; do
    # One tab-separated line per entry, no value; anything else in the output is not an entry (a node warning, say).
    [[ "$line" == *$'\t'* ]] || continue
    IFS=$'\t' read -r name kind env owner share roles machines fp last4 disabled <<<"$line"
    # The VM is the less trusted side of this copy: nothing it lists is used before it matches what a vault entry can be.
    bad=$(vault_shape_problems "$name" "$kind" "$env" "$owner" "$share" "$roles" "$machines" "$fp")
    [ -z "${disabled:-}" ] || [ "$disabled" = 0 ] || [ "$disabled" = 1 ] || bad="${bad:+$bad }disabled"
    if [ -n "$bad" ]; then
      warn "vault: an entry the VM listed is not shaped like a vault entry; skipped ($(tr -cd 'A-Za-z0-9._-' <<<"${name:0:40}"): its $bad field does not match)"
      skipped=$((skipped + 1))
      rc=1
      continue
    fi
    disabled=${disabled:-0}
    listed=$((listed + 1))
    l4=$(tr -cd 'A-Za-z0-9_-' <<<"$last4")
    case "$name" in host-*) kept=$((kept + 1)); continue ;; esac
    if [ "$disabled" = 1 ]; then
      vault_list_add "$VAULT_DISABLED" "$name"
    else
      vault_list_drop "$VAULT_DISABLED" "$name" || true
    fi
    target=$(vault_target "$name" "$kind" "$owner" "$share" "$roles")
    if [ "$target" != extra ] && [[ "$target" != person-extra:* ]]; then
      if [ -f "$target" ]; then
        hostfp=$(vault_fp "$target")
        if [ "$hostfp" = "$fp" ]; then
          same=$((same + 1))
          [ "$kind" = antigravity ] && [ ! -f "${target}.meta" ] && vault_write_gemini_meta "$target" "$share" "$roles" "$machines"
        elif [ "$kind" = antigravity ]; then
          # Antigravity OAuth tokens refresh automatically in the VM (server/agyAccounts.ts): keep the host backup current,
          # keeping the previous bundle as <name>.prev, and leave an existing <name>.meta untouched so host grant edits win.
          vault_fetch "$name" "$kind" "$fp" "$tmp" || { rc=1; VAULT_PULL_NEWS+="$name was not copied. "; continue; }
          mv -f "$target" "${target}.prev"
          mv -f "$tmp" "$target"
          chmod 0600 "$target"
          [ -f "${target}.meta" ] || vault_write_gemini_meta "$target" "$share" "$roles" "$machines"
          copied=$((copied + 1))
          log "vault: updated $name from the VM (…$l4, $fp; it was $hostfp; the old one kept as ${target}.prev)"
        else
          conflicts=$((conflicts + 1))
          warn "vault: conflict on $name: the VM holds …$l4 ($fp), the host file holds …$(vault_last4 "$target" "$kind") ($hostfp); the host file wins and the next sync rotates the VM entry to it. To keep the VM's value instead, put it in $target"
          VAULT_PULL_NEWS+="$name differs between the VM (…$l4) and the host file (…$(vault_last4 "$target" "$kind")): the host file wins. "
        fi
        continue
      fi
      if [ -f "$VAULT_SEEN" ] && grep -qxF -e "$name" "$VAULT_SEEN"; then
        gone=$((gone + 1))
        VAULT_PULL_GONE+=("$name")
        log "vault: not copied: $name (…$l4): its file was removed from this host on purpose; the next sync removes the entry from the VM"
        continue
      fi
      vault_fetch "$name" "$kind" "$fp" "$tmp" || { rc=1; VAULT_PULL_NEWS+="$name was not copied. "; continue; }
      # A classic GitHub token is not what the sync takes for github-token (fine-grained only): kept under people/<owner>/extras/<name>/ instead.
      if [ "$kind" = github ] && ! [[ "$(tr -d '[:space:]' <"$tmp")" =~ ^github_pat_ ]]; then
        pdir=${target#"$VAULT_PEOPLE/"}
        target="person-extra:$VAULT_PEOPLE/${pdir%%/*}/extras/$name"
      else
        pdir=${target#"$VAULT_PEOPLE/"}
        vault_dir0700 "$FFF_VM_ETC/secrets" "$VAULT_PEOPLE" "$VAULT_PEOPLE/${pdir%%/*}" "$(dirname "$target")"
        if ln "$tmp" "$target" 2>/dev/null; then
          rm -f "$tmp"
          chmod 0600 "$target"
          [ "$kind" = antigravity ] && vault_write_gemini_meta "$target" "$share" "$roles" "$machines"
          copied=$((copied + 1))
          log "vault: copied $name (…$l4, $fp) from the VM to $target"
        else
          rm -f "$tmp"
          warn "vault: $target appeared while $name was being copied; the host file wins"
        fi
        continue
      fi
    fi
    # An entry kept as {value,meta}: owned entries go under people/<owner>/extras/<name>/ (w9741), ownerless entries go under $VAULT_EXTRA/<name>/.
    local extra_root=$VAULT_EXTRA legacy_extra=""
    if [[ "$target" == person-extra:* ]]; then
      d=${target#person-extra:}
      extra_root=$(dirname "$d")
      legacy_extra=$VAULT_EXTRA/$name
    else
      d=$VAULT_EXTRA/$name
    fi
    local want_meta
    want_meta=$(printf 'kind=%s\nenv=%s\nowner=%s\nshare=%s\nroles=%s\nmachines=%s\ndisabled=%s' "$kind" "$env" "$owner" "$share" "$roles" "$machines" "$disabled")
    if [ -f "$d/value" ] && [ "$(vault_fp "$d/value")" = "$fp" ]; then
      if [ ! -f "$d/meta" ] || [ "$(cat "$d/meta")" != "$want_meta" ]; then
        meta=$d/meta.tmp
        (umask 077 && printf '%s\n' "$want_meta" >"$meta")
        mv -f "$meta" "$d/meta"
      fi
      if [ -n "$legacy_extra" ] && [ -d "$legacy_extra" ]; then
        rm -rf -- "${VAULT_EXTRA:?}/$name"
        log "vault: removed legacy copy $legacy_extra (already under $d)"
      fi
      same=$((same + 1))
      continue
    fi
    [ -f "$tmp" ] || vault_fetch "$name" "$kind" "$fp" "$tmp" || { rc=1; VAULT_PULL_NEWS+="$name was not copied. "; continue; }
    if [[ "$target" == person-extra:* ]]; then
      vault_dir0700 "$FFF_VM_ETC/secrets" "$VAULT_PEOPLE" "$(dirname "$extra_root")" "$extra_root" "$d"
    else
      vault_dir0700 "$FFF_VM_ETC/secrets" "$VAULT_EXTRA" "$d"
    fi
    hostfp=""
    if [ -f "$d/value" ]; then
      hostfp=$(vault_fp "$d/value")
      mv -f "$d/value" "$d/value.prev"
    fi
    mv -f "$tmp" "$d/value"
    meta=$d/meta.tmp
    (umask 077 && printf '%s\n' "$want_meta" >"$meta")
    mv -f "$meta" "$d/meta"
    copied=$((copied + 1))
    if [ -n "$legacy_extra" ] && [ -d "$legacy_extra" ]; then
      rm -rf -- "${VAULT_EXTRA:?}/$name"
      log "vault: migrated $name from $legacy_extra to $d (…$l4, $fp)"
    elif [ -n "$hostfp" ]; then
      log "vault: updated the copy of $name from the VM (…$l4, $fp; it was $hostfp; the old one kept as $d/value.prev)"
    else
      log "vault: copied $name (…$l4, $fp) from the VM to $d/value"
    fi
  done <<<"$manifest"
  rm -f "$tmp"
  vault_pull_tombstones
  log "vault: copy from the VM: $listed entries; $copied copied, $same already here, $conflicts conflicts, $gone deleted here, not copied back, $kept old host-… names, $skipped skipped"
  return "$rc"
}

# vault_pull_tombstones: honour VM deletion tombstones (`fffctl vault export --deleted`, w9741) by removing host copies
# whose fingerprint matches the deleted entry, so a portal delete stays deleted across vault-sync and VM rebuilds.
# A portal older than w9741 does not know --deleted and is skipped quietly. Each applied tombstone is recorded in
# $VAULT_TOMBSTONES so putting the same token back on the host later is not undone by an older tombstone.
vault_pull_tombstones() {
  local del_out line name kind owner fp at bad key target removed=0
  local -a seen_tombstones=()
  if ! del_out=$(vssh 'sudo fffctl vault export --deleted' 2>&1); then
    return 0
  fi
  while IFS= read -r line; do
    [[ "$line" == *$'\t'* ]] || continue
    IFS=$'\t' read -r name kind owner fp at <<<"$line"
    bad=$(vault_tombstone_problems "$name" "$kind" "$owner" "$fp" "$at")
    if [ -n "$bad" ]; then
      warn "vault: a deletion record from the VM is malformed; skipped ($(tr -cd 'A-Za-z0-9._-' <<<"${name:0:40}"): its $bad field does not match)"
      continue
    fi
    key=$(printf '%s\t%s\t%s' "$name" "$fp" "$at")
    seen_tombstones+=("$key")
    if [ -f "$VAULT_TOMBSTONES" ] && grep -qxF -e "$key" "$VAULT_TOMBSTONES"; then
      continue
    fi
    target=$(vault_target "$name" "$kind" "$owner" "$share" "$roles")
    if [[ "$target" == person-extra:* ]]; then
      local pex=${target#person-extra:}
      if [ -f "$pex/value" ]; then
        if [ "$(vault_fp "$pex/value")" = "$fp" ]; then
          rm -rf -- "${pex:?}"
          vault_list_drop "$VAULT_SEEN" "$name" || true
          vault_list_drop "$VAULT_DISABLED" "$name" || true
          removed=$((removed + 1))
          log "vault: removed host copy of $name ($pex; deleted in the VM, $fp)"
        else
          log "vault: $name was deleted in the VM ($fp), but $pex/value holds a different value ($(vault_fp "$pex/value")); keeping host copy"
        fi
      fi
    elif [ "$target" != extra ] && [ -f "$target" ]; then
      if [ "$(vault_fp "$target")" = "$fp" ]; then
        rm -f -- "$target"
        if [ "$kind" = antigravity ]; then
          rm -f -- "${target}.meta" "${target}.prev"
        fi
        vault_list_drop "$VAULT_SEEN" "$name" || true
        vault_list_drop "$VAULT_DISABLED" "$name" || true
        removed=$((removed + 1))
        log "vault: removed host copy of $name ($target; deleted in the VM, $fp)"
      else
        log "vault: $name was deleted in the VM ($fp), but $target holds a different value ($(vault_fp "$target")); keeping host file"
      fi
    fi
    if [ -f "$VAULT_EXTRA/$name/value" ]; then
      if [ "$(vault_fp "$VAULT_EXTRA/$name/value")" = "$fp" ]; then
        rm -rf -- "${VAULT_EXTRA:?}/$name"
        vault_list_drop "$VAULT_SEEN" "$name" || true
        vault_list_drop "$VAULT_DISABLED" "$name" || true
        removed=$((removed + 1))
        log "vault: removed host copy of $name ($VAULT_EXTRA/$name; deleted in the VM, $fp)"
      else
        log "vault: $name was deleted in the VM ($fp), but $VAULT_EXTRA/$name/value holds a different value ($(vault_fp "$VAULT_EXTRA/$name/value")); keeping host copy"
      fi
    fi
  done <<<"$del_out"
  if [ ${#seen_tombstones[@]} -gt 0 ]; then
    (umask 077 && printf '%s\n' "${seen_tombstones[@]}" >"$VAULT_TOMBSTONES.tmp") && mv -f "$VAULT_TOMBSTONES.tmp" "$VAULT_TOMBSTONES"
  elif [ -f "$VAULT_TOMBSTONES" ]; then
    (umask 077 && : >"$VAULT_TOMBSTONES.tmp") && mv -f "$VAULT_TOMBSTONES.tmp" "$VAULT_TOMBSTONES"
  fi
  [ "$removed" -eq 0 ] || log "vault: applied $removed VM deletion(s) to host copies"
}

# vault_migrate_legacy_extras: move any owned entry still sitting in $VAULT_EXTRA/<name>/ (from before w9741) into
# $VAULT_PEOPLE/<owner>/extras/<name>/, skipping pre-migration antigravity backups that already live in gemini-tokens/.
vault_migrate_legacy_extras() {
  local d name kind env owner share roles machines disabled bad lower pd own_dir dest exfp gfile gmatch
  [ -d "$VAULT_EXTRA" ] || return 0
  for d in "$VAULT_EXTRA"/*/; do
    [ -f "${d}value" ] && [ -f "${d}meta" ] || continue
    name=$(basename "$d")
    [[ "$name" =~ ^[a-z0-9][a-z0-9._-]{0,39}$ ]] || continue
    kind=$(sed -n 's/^kind=//p' "${d}meta"); env=$(sed -n 's/^env=//p' "${d}meta"); owner=$(sed -n 's/^owner=//p' "${d}meta")
    share=$(sed -n 's/^share=//p' "${d}meta"); roles=$(sed -n 's/^roles=//p' "${d}meta"); machines=$(sed -n 's/^machines=//p' "${d}meta")
    disabled=$(sed -n 's/^disabled=//p' "${d}meta")
    bad=$(vault_shape_problems "$name" "$kind" "$env" "$owner" "$share" "$roles" "$machines")
    [ -z "$disabled" ] || [ "$disabled" = 0 ] || [ "$disabled" = 1 ] || bad="${bad:+$bad }disabled"
    [ -z "$bad" ] || continue
    vault_is_personal_extra "$kind" "$owner" "$share" "$roles" || continue
    # Keep w9697's pre-migration antigravity safety: a leftover vault-extra/agy-ben whose bundle already lives in
    # people/<owner>/gemini-tokens/ (or was deleted from people/) is left for vault_restore_extras to skip, not migrated.
    if [ "$kind" = antigravity ]; then
      [[ " ${VAULT_PULL_GONE[*]:-} " == *" $name "* ]] && continue
      exfp=$(vault_fp "${d}value")
      gmatch=""
      for gfile in "$VAULT_PEOPLE/$owner/gemini-tokens"/*; do
        [ -f "$gfile" ] || continue
        case "$(basename "$gfile")" in *.meta | *.prev | *.tmp) continue ;; esac
        if [ "$(vault_fp "$gfile")" = "$exfp" ]; then gmatch=$gfile; break; fi
      done
      [ -z "$gmatch" ] || continue
    fi
    own_dir=$owner
    lower=$(tr '[:upper:]' '[:lower:]' <<<"$owner")
    for pd in "$VAULT_PEOPLE"/*/; do
      [ -d "$pd" ] || continue
      [ "$(tr '[:upper:]' '[:lower:]' <<<"$(basename "$pd")")" = "$lower" ] && own_dir=$(basename "$pd")
    done
    dest=$VAULT_PEOPLE/$own_dir/extras/$name
    if [ -f "$dest/value" ]; then
      if [ "$(vault_fp "$dest/value")" = "$(vault_fp "${d}value")" ]; then
        rm -rf -- "${VAULT_EXTRA:?}/$name"
        log "vault: removed duplicate legacy copy $VAULT_EXTRA/$name (already under $dest)"
      fi
      continue
    fi
    vault_dir0700 "$FFF_VM_ETC/secrets" "$VAULT_PEOPLE" "$VAULT_PEOPLE/$own_dir" "$VAULT_PEOPLE/$own_dir/extras" "$dest"
    (umask 077 && cp "${d}value" "$dest/value.tmp" && cp "${d}meta" "$dest/meta.tmp")
    chmod 0600 "$dest/value.tmp" "$dest/meta.tmp"
    if [ "$(vault_fp "$dest/value.tmp")" = "$(vault_fp "${d}value")" ]; then
      mv -f "$dest/value.tmp" "$dest/value"
      mv -f "$dest/meta.tmp" "$dest/meta"
      rm -rf -- "${VAULT_EXTRA:?}/$name"
      log "vault: migrated $name from $VAULT_EXTRA/$name to $dest"
    else
      rm -f "$dest/value.tmp" "$dest/meta.tmp"
    fi
  done
}

# vault_restore_extras: restore personal extras ($VAULT_PEOPLE/*/extras/*/, w9741) and shared extras ($VAULT_EXTRA/*/)
# into a VM that lacks them (e.g. a rebuilt VM). Only ever creates: an entry the VM has is never changed from here.
# Returns 1 when one could not be put.
vault_restore_extras() {
  local d name kind env owner share roles machines disabled args rc=0 have out bad
  local -a dirs=()
  vault_migrate_legacy_extras
  for d in "$VAULT_PEOPLE"/*/extras/*/; do [ -d "$d" ] && dirs+=("$d"); done
  for d in "$VAULT_EXTRA"/*/; do [ -d "$d" ] && dirs+=("$d"); done
  [ ${#dirs[@]} -gt 0 ] || return 0
  have=$(vssh 'sudo fffctl vault list --names') || return 1
  for d in "${dirs[@]}"; do
    [ -f "${d}value" ] && [ -f "${d}meta" ] || continue
    name=$(basename "$d")
    [[ "$name" =~ ^[a-z0-9][a-z0-9._-]{0,39}$ ]] || { warn "vault: $d is not named like an entry; skipped"; rc=1; continue; }
    grep -qxF -e "$name" <<<"$have" && {
      if [[ " ${synced[*]:-} " == *" $name "* ]]; then
        warn "vault: $d duplicates a people/ entry ($name); remove $d"
      fi
      continue
    }
    kind=$(sed -n 's/^kind=//p' "${d}meta"); env=$(sed -n 's/^env=//p' "${d}meta"); owner=$(sed -n 's/^owner=//p' "${d}meta")
    share=$(sed -n 's/^share=//p' "${d}meta"); roles=$(sed -n 's/^roles=//p' "${d}meta"); machines=$(sed -n 's/^machines=//p' "${d}meta")
    disabled=$(sed -n 's/^disabled=//p' "${d}meta")
    bad=$(vault_shape_problems "$name" "$kind" "$env" "$owner" "$share" "$roles" "$machines")
    [ -z "$disabled" ] || [ "$disabled" = 0 ] || [ "$disabled" = 1 ] || bad="${bad:+$bad }disabled"
    if [ -n "$bad" ]; then
      warn "vault: ${d}meta is not a vault entry's grants ($bad); $name not restored"
      rc=1
      continue
    fi
    # A leftover vault-extra/<name> for an entry that now lives under people/ (or was deleted from people/, or was renamed
    # to vault-<owner>-<n> under people/<owner>/gemini-tokens/) must not double-restore or re-add it.
    if [ "$kind" = antigravity ] && [ "$owner" != - ]; then
      if [[ " ${VAULT_PULL_GONE[*]:-} " == *" $name "* ]]; then
        warn "vault: $d is a leftover copy of $name (deleted from $VAULT_PEOPLE); not restored (remove $d)"
        continue
      fi
      local exfp gmatch="" gfile
      exfp=$(vault_fp "${d}value")
      for gfile in "$VAULT_PEOPLE/$owner/gemini-tokens"/*; do
        [ -f "$gfile" ] || continue
        case "$(basename "$gfile")" in *.meta | *.prev | *.tmp) continue ;; esac
        if [ "$(vault_fp "$gfile")" = "$exfp" ]; then gmatch=$gfile; break; fi
      done
      if [ -n "$gmatch" ]; then
        log "vault: $d is a backup of the sign-in now at $gmatch; skipped (remove $d once verified)"
        continue
      fi
    fi
    args="--name $name --kind $kind --share $share --roles $roles --machines '$machines'"
    [ "$env" = - ] || args+=" --env $env"
    [ "$owner" = - ] || args+=" --owner $owner"
    [ "$disabled" = 1 ] && args+=" --disable"
    # shellcheck disable=SC2029 # the entry is built on this side on purpose: every part of it matched a pattern above
    if out=$(vssh "sudo fffctl vault put $args --stdin" <"${d}value" 2>&1); then
      have+=$'\n'"$name"
      log "vault: restored $name into the VM (${out%%:*}, …$(vault_last4 "${d}value" "$kind"))"
    else
      warn "vault: $name: ${out##*vault: }"
      rc=1
    fi
  done
  return "$rc"
}

# vault_sync: the VM's own entries copied here first (vault_pull), then every person's tokens from this host into the VM's vault,
# the entries whose file is gone removed, the extras put back into a VM that lacks them, and the key's spare copy brought up to
# date. Returns 1 when something was skipped (each said why), 0 otherwise. The installer's
# sync (guest.sh) and `fff-vm vault-sync` run this one function; install.sh keeps the installed copy of this file in step with
# the checkout in every mode (install_host_scripts, lib.sh). An entry whose file exists is never removed.
vault_sync() {
  local dir person lower name rc=0 kind file pulled=0 distrust=0
  local -a synced=()
  local -A legacy=() # an entry named as before w748 (host-…) -> the name it has now (vault-…)
  if [ "${DRY_RUN:-0}" = 1 ]; then log "DRY-RUN would sync $VAULT_PEOPLE/*/{claude,github}-token into the VM's vault"; return 0; fi
  vssh 'sudo fffctl vault list --names' >/dev/null 2>&1 || { warn "vault: the VM's portal has no vault yet (sudo fff-vm ssh 'sudo fffctl update' first)"; return 1; }
  # What only the VM has comes here before anything is removed there (w749). When some of it could not be copied, only the entries
  # the copy classed as deleted here on purpose are removed below (w8097), and nothing when the list could not be read: an entry
  # added in the VM is missing from the host's files until it is copied, and the sync would take it for one to delete.
  vault_pull || pulled=1
  if [ -d "$VAULT_PEOPLE" ]; then
    chmod 0700 "$FFF_VM_ETC/secrets" "$VAULT_PEOPLE"
    for dir in "$VAULT_PEOPLE"/*/; do
      [ -d "$dir" ] || continue
      person=$(basename "$dir")
      [[ "$person" =~ ^[A-Za-z0-9._-]{1,30}$ ]] || { warn "vault: $dir is not named for a portal user id; skipped"; rc=1; continue; }
      lower=$(tr '[:upper:]' '[:lower:]' <<<"$person")
      # The single files, then the pool's extra tokens (claude-tokens/<name>): "kind|file|vault entry name|name before w748" per token.
      local -a todo=()
      todo+=("claude|${dir}claude-token|vault-$lower|host-$lower-claude" "github|${dir}github-token|vault-$lower-github|host-$lower-github")
      if [ -d "${dir}claude-tokens" ]; then
        chmod 0700 "${dir}claude-tokens"
        for file in "${dir}claude-tokens"/*; do
          [ -f "$file" ] || continue
          local slot
          slot=$(tr '[:upper:]' '[:lower:]' <<<"$(basename "$file")")
          [[ "$slot" =~ ^[a-z0-9][a-z0-9._-]{0,15}$ ]] || { warn "vault: $file is not named 1-16 of a-z 0-9 . _ - (starting with a letter or digit); skipped"; rc=1; continue; }
          todo+=("claude|$file|vault-$lower-$slot|host-$lower-claude-$slot")
        done
      fi
      if [ -d "${dir}gemini-tokens" ]; then
        chmod 0700 "${dir}gemini-tokens"
        for file in "${dir}gemini-tokens"/*; do
          [ -f "$file" ] || continue
          local gslot
          gslot=$(basename "$file")
          case "$gslot" in *.meta | *.prev | *.tmp) continue ;; esac
          gslot=$(tr '[:upper:]' '[:lower:]' <<<"$gslot")
          [[ "$gslot" =~ ^[a-z0-9][a-z0-9._-]{0,15}$ ]] || { warn "vault: $file is not named 1-16 of a-z 0-9 . _ - (starting with a letter or digit); skipped"; rc=1; continue; }
          todo+=("antigravity|$file|vault-$lower-$gslot|")
        done
      fi
      local item
      for item in "${todo[@]}"; do
        IFS='|' read -r kind file name old <<<"$item"
        [ -f "$file" ] || continue
        chmod 0600 "$file"
        # Two files cannot share an entry: person "ben" with a pool file "github" and a github-token, or person "ben-1" and
        # person "ben" with a pool file "1". The first wins, the second is said.
        if [[ " ${synced[*]} " == *" $name "* ]]; then
          warn "vault: $file would make the entry $name, which another file already makes; skipped (rename it)"
          rc=1
          continue
        fi
        # Named before it is checked: an entry whose file exists is never removed, even when the file is not a token now (a bad paste).
        synced+=("$name")
        [ -z "$old" ] || legacy["$old"]=$name
        if ! vault_value_ok "$kind" "$file"; then
          case "$kind" in
            claude) warn "vault: $file is not one 'claude setup-token' token (sk-ant-oat01-...); skipped (its content is not shown)" ;;
            github) warn "vault: $file is not one fine-grained GitHub token (github_pat_...); skipped (its content is not shown)" ;;
            antigravity) warn "vault: $file is not one Antigravity CLI sign-in bundle; skipped (its content is not shown)" ;;
          esac
          rc=1
          continue
        fi
        local is_dis=0
        [ -f "$VAULT_DISABLED" ] && grep -qxF -e "$name" "$VAULT_DISABLED" && is_dis=1
        if [ "$kind" = antigravity ]; then
          local gtype=gemini gkind=antigravity gshare=owner groles=workers,standing gmachines='*' gbad=""
          if [ -f "${file}.meta" ]; then
            chmod 0600 "${file}.meta"
            gtype=$(sed -n 's/^type=//p' "${file}.meta")
            gkind=$(sed -n 's/^kind=//p' "${file}.meta")
            gshare=$(sed -n 's/^share=//p' "${file}.meta")
            groles=$(sed -n 's/^roles=//p' "${file}.meta")
            gmachines=$(sed -n 's/^machines=//p' "${file}.meta")
            [ "$gtype" = gemini ] || gbad="type"
            [ "$gkind" = antigravity ] || gbad="${gbad:+$gbad }kind"
            local sbad
            sbad=$(vault_shape_problems "$name" "${gkind:-invalid}" - "$person" "$gshare" "$groles" "$gmachines")
            [ -z "$sbad" ] || gbad="${gbad:+$gbad }$sbad"
            if [ -n "$gbad" ]; then
              warn "vault: ${file}.meta is not a gemini-tokens entry's metadata ($gbad); $name skipped"
              rc=1
              continue
            fi
          fi
          vault_put "$name" "$kind" "$person" "$file" "$gshare" "$groles" "$gmachines" "$is_dis" || rc=1
        else
          vault_put "$name" "$kind" "$person" "$file" owner workers,standing '*' "$is_dis" || rc=1
        fi
      done
    done
  fi
  # Entries whose file is gone are removed. A scan that found no token file at all while the vault holds vault-* or host-*
  # (or previously synced gemini-tokens) entries is not trusted (a folder that moved, a script that does not know a layout:
  # w744 removed a whole pool this way): nothing is removed then, unless `fff-vm vault-sync --prune` says so.
  local -a held=() extras=() unremoved=()
  local listed d exname
  vault_restore_extras || rc=1
  for d in "$VAULT_PEOPLE"/*/extras/*/ "$VAULT_EXTRA"/*/; do
    [ -f "${d}value" ] || continue
    exname=$(basename "$d")
    [[ " ${VAULT_PULL_GONE[*]:-} " == *" $exname "* ]] && continue
    extras+=("$exname")
  done
  listed=$(vssh 'sudo fffctl vault list --names') || listed=""
  for name in $listed; do
    case "$name" in
      vault-* | host-*) held+=("$name") ;;
      *) [ -f "$VAULT_SEEN" ] && grep -qxF -e "$name" "$VAULT_SEEN" && held+=("$name") ;;
    esac
  done
  if [ ${#held[@]} -gt 0 ] && [ ${#synced[@]} -eq 0 ] && [ "${VAULT_PRUNE:-0}" != 1 ]; then
    warn "vault: found no token file under $VAULT_PEOPLE (claude-token, claude-tokens/<name>, gemini-tokens/<name>, github-token) but the vault holds ${held[*]}: removed none. If every person's files are really gone, run: sudo fff-vm vault-sync --prune"
    rc=1
    distrust=1
  elif [ "$pulled" = 1 ] && [ "${VAULT_PULL_LISTED:-0}" != 1 ]; then
    # The VM's list could not be read at all: the copy classed nothing, so nothing here can tell a deletion from an entry the
    # VM added. Nothing is removed.
    warn "vault: nothing was removed from the VM, because its own entries could not be copied here first (the warning above says why); run the sync again after that is fixed"
    rc=1
  elif [ "$pulled" = 1 ]; then
    # The copy read the list but skipped or could not fetch some entries (w8097, enforcing w8078's warn-only rule on lothsahn's
    # go, 2026-12-04). Only the entries the copy itself classed as deleted here on purpose go: the last full sync had a file for
    # them (vault-synced) and the file is gone. That class can never hold an entry only the VM has (it is not in vault-synced),
    # nor one the copy skipped or could not fetch (a skipped line is dropped before it is classed, and the class is decided
    # before any fetch). Every other entry the host has no file for stays until a sync whose copy is whole.
    local -a kept=() gone=()
    for name in "${held[@]+"${held[@]}"}"; do
      [[ " ${synced[*]:-} ${extras[*]:-} " == *" $name "* ]] && continue
      if [[ " ${VAULT_PULL_GONE[*]:-} " == *" $name "* ]]; then
        if vssh "sudo fffctl vault remove $name" >/dev/null; then
          log "vault: removed $name (its file is gone from $VAULT_PEOPLE; the copy from the VM found it deleted here on purpose)"
          vault_list_drop "$VAULT_DISABLED" "$name" || true
          gone+=("$name")
        else
          # Said and kept (w8145): its name stays in vault-synced, so the next sync tries the removal again.
          warn "vault: could not remove $name from the VM (the error above says why); it stays until the next sync"
          kept+=("$name")
          rc=1
        fi
      else
        kept+=("$name")
      fi
    done
    warn "vault: the copy from the VM skipped or could not fetch some entries (the warnings above say which): only entries deleted here on purpose were removed; kept: ${kept[*]:-none}; run the sync again after that is fixed"
    rc=1
    # The removed names leave vault-synced (the rest of it stays as the last full sync wrote it): the same name added in the VM
    # again later is then copied here, not taken for a deletion.
    if [ ${#gone[@]} -gt 0 ] && [ -f "$VAULT_SEEN" ]; then
      # grep exits 1 when no line is left (every name removed: an empty list is right) and 2 on an error: then the file is kept
      # as it was (w8145), never replaced by an empty or cut one.
      local st=0
      (umask 077 && grep -vxF -f <(printf '%s\n' "${gone[@]}") "$VAULT_SEEN" >"$VAULT_SEEN.tmp") || st=$?
      if [ "$st" -le 1 ]; then
        mv -f "$VAULT_SEEN.tmp" "$VAULT_SEEN"
      else
        rm -f "$VAULT_SEEN.tmp"
        warn "vault: could not rewrite $VAULT_SEEN; it is kept as it was (if the VM adds ${gone[*]} back before the next full sync, the copy takes them for a deletion again)"
        rc=1
      fi
    fi
  else
    for name in "${held[@]}"; do
      [[ " ${synced[*]} ${extras[*]:-} " == *" $name "* ]] && continue
      # An entry under the name before w748 whose file still exists is kept until the entry under its new name is in the
      # vault: the portal renames it when it takes the same token (fffctl vault put). One left over beside the new entry
      # holds another token (the file was changed meanwhile): its file now feeds the new entry, so it goes.
      if [ -n "${legacy[$name]:-}" ]; then
        if [[ " ${held[*]} " == *" ${legacy[$name]} "* ]]; then
          if vssh "sudo fffctl vault remove $name" >/dev/null; then
            log "vault: removed $name (its file now feeds ${legacy[$name]})"
          else
            warn "vault: could not remove $name from the VM (the error above says why); it stays until the next sync"
            rc=1
          fi
        else
          warn "vault: $name stays: its new name ${legacy[$name]} is not in the vault yet (the portal needs fffctl update for the rename); run the sync again after it"
          rc=1
        fi
        continue
      fi
      if vssh "sudo fffctl vault remove $name" >/dev/null; then
        log "vault: removed $name (its file is gone from $VAULT_PEOPLE)"
        vault_list_drop "$VAULT_DISABLED" "$name" || true
      else
        warn "vault: could not remove $name from the VM (the error above says why); it stays until the next sync"
        unremoved+=("$name") # still in vault-synced: the next copy takes it for a deletion, not for an entry to copy back
        rc=1
      fi
    done
  fi
  # The names that have a file now: the next pull leaves an entry out when its file is removed (it is a deletion), and copies one
  # that is not on the list (it was added in the VM).
  # (Not after a scan that found no file at all: that list would say every entry was removed on purpose.)
  if [ "$pulled" = 0 ] && [ "$distrust" = 0 ]; then
    (umask 077 && printf '%s\n' "${synced[@]+"${synced[@]}"}" "${unremoved[@]+"${unremoved[@]}"}" >"$VAULT_SEEN.tmp") && mv -f "$VAULT_SEEN.tmp" "$VAULT_SEEN"
  fi
  vault_key_copy || rc=1
  return "$rc"
}
