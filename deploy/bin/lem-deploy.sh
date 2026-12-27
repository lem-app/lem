# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Deploying a development build of main, sourced by lem-staging-pull and
# lem-promote so both take the same steps: production runs the code path
# staging ran first.
#
#   - which commit: main's, full tier green (lem-green), later than the one
#     running, decided from main's history fetched with git (content
#     addressed), not from what an API says; lem-promote checks it is on main,
#     staging leans on the signature (bound to a push to refs/heads/main) and
#     on descent instead;
#   - which image: main-<commit>'s digest, verified with the pinned cosign as
#     signed by publish-main.yml on refs/heads/main for that very commit;
#   - the switch: a record written and read back BEFORE anything changes;
#   - unhealthy or cut short: the image is swapped back only on positive
#     evidence that no migration ran. Every other case stays as it is and
#     says DOWN: never an image swap across a migration.
#
# The test seams (LEM_GITHUB_API, LEM_REGISTRY, LEM_GIT_URL, LEM_COSIGN, ...)
# are read only under LEM_TEST=1 and not root; anywhere else they are
# ignored.

LEM_REPO=lem-app/lem
LEM_DEV_WORKFLOW=.github/workflows/publish-main.yml
LEM_DEV_IDENTITY="https://github.com/$LEM_REPO/$LEM_DEV_WORKFLOW@refs/heads/main"
LEM_DEV_ISSUER=https://token.actions.githubusercontent.com

lem_test_mode() { [ "${LEM_TEST:-}" = 1 ] && [ "$(id -u)" != 0 ]; }
if lem_test_mode; then
  LEM_GITHUB_API="${LEM_GITHUB_API:-https://api.github.com}"
  LEM_REGISTRY="${LEM_REGISTRY:-https://ghcr.io}"
  LEM_GIT_URL="${LEM_GIT_URL:-https://github.com/$LEM_REPO.git}"
  LEM_COSIGN_DIR="${LEM_COSIGN_DIR:-/usr/local/lib/lem}"
  LEM_COSIGN_URL="${LEM_COSIGN_URL:-https://github.com/sigstore/cosign/releases/download}"
  LEM_STAGING_MARKER="${LEM_STAGING_MARKER:-/etc/lem/staging-instance}"
else
  LEM_GITHUB_API=https://api.github.com
  LEM_REGISTRY=https://ghcr.io
  LEM_GIT_URL="https://github.com/$LEM_REPO.git"
  LEM_COSIGN_DIR=/usr/local/lib/lem
  LEM_COSIGN_URL=https://github.com/sigstore/cosign/releases/download
  LEM_STAGING_MARKER=/etc/lem/staging-instance
  unset LEM_COSIGN LEM_TEST_CLOCK LEM_TEST_FULL LEM_TEST_CRASH
fi
LEM_OPT="${LEM_OPT:-$LEM_BUNDLE}"
LEM_HEALTH_TIMEOUT="${LEM_HEALTH_TIMEOUT:-120}"
LEM_HEALTH_SETTLE="${LEM_HEALTH_SETTLE:-15}"
LEM_DEPLOY_MIN_FREE_MB="${LEM_DEPLOY_MIN_FREE_MB:-2048}"
[[ "$LEM_DEPLOY_MIN_FREE_MB" =~ ^[0-9]{1,7}$ ]] || LEM_DEPLOY_MIN_FREE_MB=2048
# Set by the commands from their own flags, never from the environment.
LEM_DRY_RUN=0
LEM_DEPLOY_OVER_DOWN=0

# shellcheck source=lem-green
. "$(dirname "${BASH_SOURCE[0]}")/lem-green"

lem_now() {
  if [ -n "${LEM_TEST_CLOCK:-}" ]; then cat "$LEM_TEST_CLOCK"; else date -u +%s; fi
}
lem_sleep() {
  if [ -n "${LEM_TEST_CLOCK:-}" ]; then
    echo $(($(cat "$LEM_TEST_CLOCK") + $1)) >"$LEM_TEST_CLOCK"
  else
    sleep "$1"
  fi
}
lem_iso() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

lem_test_crash() {
  if [ "${LEM_TEST_CRASH:-}" = "$1" ] && lem_test_mode; then
    kill -KILL "$$"
    exit 137
  fi
}

# lem_write FILE: stdin becomes FILE, whole or not at all. Fails on any error
# (a full disk).
lem_write() {
  local part="$1.part" dest="$1.part"
  # The harness's full disk: the write goes to /dev/full (ENOSPC).
  if [ -n "${LEM_TEST_FULL:-}" ] && [ "$LEM_TEST_FULL" = "${1##*/}" ] && lem_test_mode; then dest=/dev/full; fi
  (umask 077 && cat >"$dest") 2>/dev/null || { rm -f "$part"; return 1; }
  sync -- "$part" 2>/dev/null && mv -f "$part" "$1" && sync -- "$(dirname "$1")" 2>/dev/null
}

lem_deploy_tools() {
  local t
  for t in curl jq git flock tar sha256sum docker timeout cmp; do
    command -v "$t" >/dev/null 2>&1 || lem_die "$t is not installed on this host (deploy/host/provision.sh installs it)"
  done
}

# Two independent marks say "staging": lem.env's own LEM_STAGING=on line
# (never the environment) and the marker file, root's, naming LEM_APP_HOST.
# lem-staging-pull needs both; lem-promote refuses either.
lem_staging_marked() { # prints why not
  local m="$LEM_STAGING_MARKER"
  [ -f "$m" ] && [ ! -L "$m" ] || { echo "there is no staging marker $m"; return 1; }
  if ! lem_test_mode; then
    [ "$(stat -c %u "$m")" = 0 ] || { echo "the staging marker $m is not root's"; return 1; }
  fi
  case "$(stat -c %a "$m")" in
    600 | 400 | 640 | 644 | 444) ;;
    *) echo "the staging marker $m may be written by others than its owner"; return 1 ;;
  esac
  [ "$(cat "$m")" = "$LEM_APP_HOST" ] || { echo "the staging marker $m does not name this host ($LEM_APP_HOST)"; return 1; }
}
lem_staging_marker_present() { [ -e "$LEM_STAGING_MARKER" ] || [ -L "$LEM_STAGING_MARKER" ]; }

# Unauthenticated, GitHub allows 60 requests an hour from one address, 304s
# included. Each answer is kept with its ETag and asked again with
# If-None-Match.
lem_header() { tr -d '\r' <"$1" | sed -n "s/^$2: *//Ip" | tail -1; }
lem_api_key() { printf '%s' "$1" | sha256sum | cut -c1-32; }
lem_api() { # PATH below the API root; prints the body
  local url="$LEM_GITHUB_API/$1" dir="$LEM_DEPLOY_DIR/http" key hdr body code etag
  key="$(lem_api_key "$url")"
  install -d -m 0700 "$dir"
  hdr="$(mktemp)" body="$(mktemp)"
  local args=(-sS --max-time 30 -D "$hdr" -o "$body" -w '%{http_code}'
    -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' -A lem-deploy)
  if [ -s "$dir/$key.etag" ] && [ -f "$dir/$key.body" ]; then
    args+=(-H "If-None-Match: $(cat "$dir/$key.etag")")
  fi
  if ! code="$(curl "${args[@]}" "$url")"; then
    rm -f "$hdr" "$body"
    echo "GitHub's API did not answer ($url)" >&2
    return 1
  fi
  etag="$(lem_header "$hdr" etag)"
  # The next page, if any (lem_api_all).
  [ "$code" != 200 ] || lem_header "$hdr" link >"$dir/$key.link"
  rm -f "$hdr"
  case "$code" in
    304)
      rm -f "$body"
      cat "$dir/$key.body"
      ;;
    200)
      # Kept only if the ETag is a plain quoted string (it goes back in a header).
      if [[ "$etag" =~ ^(W/)?\"[!#-~]*\"$ ]]; then
        mv "$body" "$dir/$key.body"
        printf '%s' "$etag" >"$dir/$key.etag"
        cat "$dir/$key.body"
      else
        rm -f "$dir/$key.etag"
        cat "$body"
        rm -f "$body"
      fi
      ;;
    403 | 429)
      rm -f "$body"
      echo "GitHub's API refused $url ($code): the hourly limit for this address is spent; the next run tries again" >&2
      return 1
      ;;
    *)
      rm -f "$body"
      echo "GitHub's API answered $code for $url" >&2
      return 1
      ;;
  esac
}
lem_api_all() {
  local p="$1" n=0 link next
  while [ "$n" -lt 10 ]; do
    lem_api "$p" | jq -r "$2" || return 1
    link="$(cat "$LEM_DEPLOY_DIR/http/$(lem_api_key "$LEM_GITHUB_API/$p").link" 2>/dev/null)"
    next="$(grep -o '<[^>]*>; *rel="next"' <<<"$link" | sed -n 1p | sed 's/^<//; s/>.*//')"
    [ -n "$next" ] || return 0
    [[ "$next" == "$LEM_GITHUB_API/"* ]] || { echo "GitHub's API named a next page elsewhere: $next" >&2; return 1; }
    p="${next#"$LEM_GITHUB_API/"}"
    n=$((n + 1))
  done
  echo "GitHub's API has more than 10 pages for $1" >&2
  return 1
}
lem_api_expire() { find "$LEM_DEPLOY_DIR/http" -type f -mtime +7 -delete 2>/dev/null || true; }

LEM_JQ_RUNS='.workflow_runs[] | [.path, (.id | tostring), .status, (.conclusion // "-"), .created_at, .event, .head_sha, (.run_attempt // "-" | tostring), (.head_branch // "-")] | @tsv'

# lem_run_jobs RUN_ID: the run's own jobs, every attempt, as
# name<TAB>conclusion<TAB>id. A check run made through the API is not one.
lem_run_jobs() {
  [[ "$1" =~ ^[0-9]+$ ]] || return 1
  lem_api_all "repos/$LEM_REPO/actions/runs/$1/jobs?filter=all&per_page=100" '.jobs[] | [.name, (.conclusion // "-"), (.id | tostring)] | @tsv'
}

lem_commit_green() {
  local rc=0
  lem_green_judge "$1" "$2" lem_run_jobs 2>&1 || rc=$?
  return "$rc"
}

# lem_commit_staging SHA RUNS QUEUE MAIN: staging's rule: when QUEUE is 1,
# the merge queue's proof (lem_green_queue, from publish-main.yml's run
# alone); else, when MAIN is 1, main's (lem_commit_green). Prints the
# reasons. Exit 0: deployable; 1: not; 2: a failed fetch.
lem_commit_staging() {
  local rc=0
  if [ "$3" = 1 ]; then
    lem_green_queue "$1" "$2" lem_run_jobs 2>&1 || rc=$?
    if [ "$rc" = 0 ]; then
      echo "the merge queue's run of $1 proved every suite"
      return 0
    fi
    [ "$rc" = 1 ] || return "$rc"
  fi
  [ "$4" = 1 ] || return 1
  lem_commit_green "$1" "$2"
}

# A bare clone of main's commits only (no trees): whether a commit is on main
# or later than another is decided from objects checked against their names,
# not from what an API says.
lem_history() {
  local g="$LEM_DEPLOY_DIR/history.git"
  if [ -d "$g" ] && [ "$(git -C "$g" config --get remote.origin.url 2>/dev/null)" = "$LEM_GIT_URL" ]; then
    git -C "$g" -c gc.auto=0 fetch -q --no-tags origin '+refs/heads/main:refs/heads/main' >/dev/null 2>&1 && return 0
  fi
  rm -rf "$g"
  git clone -q --bare --filter=tree:0 --single-branch --branch main --no-tags "$LEM_GIT_URL" "$g" >/dev/null 2>&1 ||
    { rm -rf "$g"; return 1; }
}
lem_history_has() { # SHA: the commit is in the clone (fetched by name if need be)
  local g="$LEM_DEPLOY_DIR/history.git"
  [ "$(git -C "$g" rev-parse -q --verify "$1^{commit}" 2>/dev/null)" = "$1" ] && return 0
  git -C "$g" -c gc.auto=0 fetch -q --no-tags origin "+$1:refs/lem/$1" >/dev/null 2>&1
  [ "$(git -C "$g" rev-parse -q --verify "$1^{commit}" 2>/dev/null)" = "$1" ]
}
lem_on_main() {
  local rc=0
  lem_history || { echo "could not fetch main's history from $LEM_GIT_URL"; return 2; }
  lem_history_has "$1" || { echo "$1 is not a commit of $LEM_GIT_URL"; return 1; }
  git -C "$LEM_DEPLOY_DIR/history.git" merge-base --is-ancestor "$1" refs/heads/main 2>/dev/null || rc=$?
  case "$rc" in
    0) return 0 ;;
    1) echo "$1 is not on main"; return 1 ;;
    *) echo "could not tell whether $1 is on main"; return 2 ;;
  esac
}
lem_descends() {
  local rc=0
  [ "$1" != "$2" ] || return 1
  lem_history || return 2
  lem_history_has "$1" && lem_history_has "$2" || return 2
  git -C "$LEM_DEPLOY_DIR/history.git" merge-base --is-ancestor "$1" "$2" 2>/dev/null || rc=$?
  case "$rc" in 0) return 0 ;; 1) return 1 ;; *) return 2 ;; esac
}

# lem_image_digest SHA: returns 3 when there is no such tag (yet).
lem_image_digest() {
  local tok hdr code d repo="${LEM_DEV_IMAGE#*/}"
  tok="$(curl -fsS --max-time 30 "$LEM_REGISTRY/token?scope=repository:$repo:pull&service=${LEM_DEV_IMAGE%%/*}" | jq -r .token)" ||
    { echo "the registry gave no pull token"; return 1; }
  [[ "$tok" =~ ^[A-Za-z0-9._=+/-]+$ ]] || { echo "the registry gave no pull token"; return 1; }
  hdr="$(mktemp)"
  code="$(curl -sS --max-time 30 -I -o /dev/null -D "$hdr" -w '%{http_code}' -H "Authorization: Bearer $tok" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "$LEM_REGISTRY/v2/$repo/manifests/main-$1")" || { rm -f "$hdr"; echo "the registry did not answer"; return 1; }
  d="$(lem_header "$hdr" docker-content-digest)"
  rm -f "$hdr"
  case "$code" in
    200) ;;
    404) return 3 ;;
    *) echo "the registry answered $code for $LEM_DEV_IMAGE:main-$1"; return 1 ;;
  esac
  [[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "the registry named no digest for $LEM_DEV_IMAGE:main-$1"; return 1; }
  echo "$d"
}

lem_image_commit() {
  local rev
  rev="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null)"
  [[ "$rev" =~ ^[0-9a-f]{40}$ ]] || { echo "$1 names no commit (org.opencontainers.image.revision: ${rev:-none})"; return 1; }
  echo "$rev"
}

# lem_cosign: downloaded the first time, kept only if its SHA-256 is the
# pinned one.
lem_cosign() {
  if [ -n "${LEM_COSIGN:-}" ] && lem_test_mode; then echo "$LEM_COSIGN"; return 0; fi
  local v sum bin
  v="$(sed -n 's/^COSIGN_VERSION=\(v[0-9][0-9.]*\)$/\1/p' "$LEM_PINS")"
  sum="$(sed -n 's/^COSIGN_LINUX_AMD64_SHA256=\([0-9a-f]\{64\}\)$/\1/p' "$LEM_PINS")"
  [ -n "$v" ] && [ -n "$sum" ] || { echo "$LEM_PINS pins no cosign"; return 1; }
  # (The harness may run on another architecture; its cosign is a script.)
  [ "$(uname -m)" = x86_64 ] || lem_test_mode || { echo "the pinned cosign is linux/amd64's; this host is $(uname -m)"; return 1; }
  bin="$LEM_COSIGN_DIR/cosign-$v"
  if [ -x "$bin" ] && echo "$sum  $bin" | sha256sum -c --status; then echo "$bin"; return 0; fi
  install -d -m 0755 "$LEM_COSIGN_DIR" || { echo "cannot make $LEM_COSIGN_DIR"; return 1; }
  rm -f "$bin" "$bin.part"
  curl -fsSL --max-time 600 -o "$bin.part" "$LEM_COSIGN_URL/$v/cosign-linux-amd64" ||
    { rm -f "$bin.part"; echo "could not download cosign $v"; return 1; }
  if ! echo "$sum  $bin.part" | sha256sum -c --status; then
    rm -f "$bin.part"
    echo "the downloaded cosign $v is not the pinned one (sha256 $sum); not installed"
    return 1
  fi
  chmod 0755 "$bin.part"
  mv "$bin.part" "$bin"
  lem_say "installed cosign $v at $bin"
  echo "$bin"
}

# lem_verify_image REF SHA: keyless: Sigstore's root vouches for the
# certificate GitHub's OIDC token obtained, which names publish-main.yml on
# refs/heads/main, a push of commit SHA.
lem_verify_image() {
  local cosign out
  cosign="$(lem_cosign)" || { echo "$cosign"; return 1; }
  install -d -m 0700 "$LEM_DEPLOY_DIR/sigstore"
  if ! out="$(HOME="${HOME:-/root}" TUF_ROOT="$LEM_DEPLOY_DIR/sigstore" timeout 300 "$cosign" verify \
    --certificate-identity "$LEM_DEV_IDENTITY" \
    --certificate-oidc-issuer "$LEM_DEV_ISSUER" \
    --certificate-github-workflow-repository "$LEM_REPO" \
    --certificate-github-workflow-ref refs/heads/main \
    --certificate-github-workflow-sha "$2" \
    --certificate-github-workflow-trigger push \
    --output json "$1" 2>&1 >/dev/null)"; then
    echo "$1 is not signed by $LEM_DEV_WORKFLOW on main for $2: $(tail -3 <<<"$out" | tr '\n' ' ')"
    return 1
  fi
}

# lem_bare_control REF VOLUME ARGS...: lem-control in a container with nothing
# but VOLUME (none when empty), gone after a minute.
lem_bare_control() {
  local rc=0 name="lem-bare-$$-$RANDOM"
  timeout 60 docker run --rm --name "$name" --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user 10001:10001 ${2:+--volume "$2"} --entrypoint lem-control "$1" "${@:3}" || rc=$?
  docker rm -f "$name" >/dev/null 2>&1 || true
  return "$rc"
}

# lem_image_schema REF: "unknown" from an image without the schema command,
# or one that does not answer within a minute.
lem_image_schema() {
  local s
  s="$(lem_bare_control "$1" "" schema 2>/dev/null)" || s=""
  if [[ "$s" =~ ^[0-9]{1,6}$ ]]; then echo "$s"; else echo unknown; fi
}

# lem_prune_images REF...: by ID, never forced, never a prune.
lem_prune_images() {
  local r id keep=" "
  for r in "$@"; do
    id="$(docker image inspect --format '{{.Id}}' "$r" 2>/dev/null)" && keep="$keep$id "
  done
  docker image ls --no-trunc --format '{{.ID}}' "$LEM_DEV_IMAGE" 2>/dev/null | sort -u | while IFS= read -r id; do
    [ -n "$id" ] || continue
    case "$keep" in *" $id "*) continue ;; esac
    if docker image rm "$id" >/dev/null 2>&1; then lem_say "removed the image $id"; else lem_say "could not remove the image $id (in use?)"; fi
  done
}

# lem_fetch_tree SHA DIR: by git, so the tree is that commit's or nothing.
lem_fetch_tree() {
  local g rc=0
  g="$(mktemp -d)"
  {
    git init -q --bare "$g" &&
      git -C "$g" fetch -q --depth=1 --no-tags "$LEM_GIT_URL" "$1" &&
      [ "$(git -C "$g" rev-parse -q --verify "$1^{commit}")" = "$1" ] &&
      git -C "$g" archive --format=tar "$1" | tar -x -C "$2" -f -
  } >/dev/null 2>&1 || rc=1
  rm -rf "$g"
  [ "$rc" = 0 ] || echo "could not fetch the tree of $1 from $LEM_GIT_URL"
  return "$rc"
}

# lem_changed_paths A B: the paths whose content differs between the trees
# of A and B, NUL-terminated, fetched by git: trees only, no file contents.
lem_changed_paths() {
  local g rc=0
  g="$(mktemp -d)"
  {
    git init -q --bare "$g" &&
      git -C "$g" remote add origin "$LEM_GIT_URL" &&
      git -C "$g" -c gc.auto=0 fetch -q --depth=1 --filter=blob:none --no-tags origin "$1" "$2" &&
      [ "$(git -C "$g" rev-parse -q --verify "$1^{commit}")" = "$1" ] &&
      [ "$(git -C "$g" rev-parse -q --verify "$2^{commit}")" = "$2" ]
  } >/dev/null 2>&1 || rc=1
  [ "$rc" = 1 ] || git -C "$g" diff --no-renames --name-only -z "$1" "$2" -- 2>/dev/null || rc=1
  rm -rf "$g"
  return "$rc"
}

# lem_sync_tree SRC DST: each file is replaced, not rewritten in place: a
# running script keeps its own copy.
lem_sync_tree() {
  local p
  [ -d "$1" ] && [ -d "$2" ] && [ "$(readlink -f "$2")" != / ] || { echo "cannot sync $1 over $2"; return 1; }
  tar -C "$1" -cf - . | tar -C "$2" -xf - || { echo "could not copy $1 over $2"; return 1; }
  while IFS= read -r p; do
    if [ ! -e "$1/$p" ] && [ ! -L "$1/$p" ]; then rm -rf -- "${2:?}/$p" || { echo "could not remove $2/$p"; return 1; }; fi
  done < <(cd "$2" && find . -mindepth 1 -depth -print)
}

lem_env_set() {
  local tmp="$LEM_ENV.new"
  awk -v k="$1" -v v="$2" '
    index($0, k "=") == 1 { if (!d) print k "=" v; d = 1; next }
    { print }
    END { if (!d) print k "=" v }' "$LEM_ENV" >"$tmp" || { rm -f "$tmp"; return 1; }
  chmod 0600 "$tmp" && lem_env_format "$tmp" || { rm -f "$tmp"; return 1; }
  lem_write "$LEM_ENV" <"$tmp" || { rm -f "$tmp"; return 1; }
  rm -f "$tmp"
  chmod 0600 "$LEM_ENV"
  [ "$(lem_env_get "$1")" = "$2" ]
}

lem_env_get() { sed -n "s/^$1=//p" "$LEM_ENV" | tail -1 | sed 's/^"\(.*\)"$/\1/'; }

lem_backup_ok() {
  # The backup is a plain tar. A partial final header can look like EOF to tar.
  local size
  size="$(stat -c %s "$1")" || return 1
  (( size > 0 && size % 512 == 0 )) || return 1
  # Read to EOF so tar can finish and report errors after the database entry.
  tar -tf "$1" 2>/dev/null | grep -cxE '(\./)?control\.db' >/dev/null
}

lem_free_ok() {
  local d avail
  for d in "$LEM_DEPLOY_DIR" "$LEM_OPT" "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)"; do
    [ -n "$d" ] && [ -d "$d" ] || continue
    avail="$(df -Pk "$d" 2>/dev/null | awk 'NR == 2 {print int($4 / 1024)}')"
    [[ "$avail" =~ ^[0-9]+$ ]] || { echo "cannot tell the free space under $d"; return 1; }
    [ "$avail" -ge "$LEM_DEPLOY_MIN_FREE_MB" ] ||
      { echo "$avail MB free under $d, under the floor of $LEM_DEPLOY_MIN_FREE_MB MB (LEM_DEPLOY_MIN_FREE_MB)"; return 1; }
  done
}

# lem_health_once IMAGE: lem-control's own health, apart from the host's;
# 503 "warning" through nginx is the host self-check's flag, not
# lem-control's. Prints why not; 2 = will not get better by waiting.
lem_health_once() {
  local id running restarts image started code body start proof="$LEM_DEPLOY_DIR/listening"
  local -a status
  id="$(lem_compose ps --all --quiet control 2>/dev/null | sed -n 1p)"
  [ -n "$id" ] || { echo "no lem-control container"; return 1; }
  read -r running restarts image started < <(docker inspect --format \
    '{{.State.Running}} {{.RestartCount}} {{.Config.Image}} {{.State.StartedAt}}' "$id" 2>/dev/null) ||
    { echo "cannot inspect lem-control"; return 1; }
  [ "$image" = "$1" ] || { echo "lem-control runs $image, not $1"; return 2; }
  [ "${restarts:-x}" = 0 ] || { echo "lem-control restarted $restarts times"; return 2; }
  [ "$running" = true ] || { echo "lem-control is not running"; return 1; }
  # Docker rotates the startup line away. Only an existing instance can
  # reuse evidence from the same start. A switch (including recovery and
  # rollback) must see the line itself on both checks. Read to EOF so a
  # failed log read cannot pass for rotation.
  start="$id $image $started"
  if ! docker logs --since "$started" "$id" 2>&1 | grep -c 'lem-control: listening' >/dev/null; then
    status=("${PIPESTATUS[@]}")
    [ "${status[*]}" = "0 1" ] && [ "${2:-}" = existing ] && [ -n "$started" ] &&
      [ "$(cat "$proof" 2>/dev/null)" = "$start" ] ||
      { echo "lem-control has not logged that it listens"; return 1; }
  fi
  lem_compose exec -T nginx wget -q -O /dev/null -T 10 http://control:8082/healthz >/dev/null 2>&1 ||
    { echo "lem-control's own /healthz (http://control:8082, from nginx) did not answer 200"; return 1; }
  body="$(mktemp)"
  code="$(curl -sS -o "$body" -w '%{http_code}' --max-time 10 --resolve "$LEM_APP_HOST:443:127.0.0.1" \
    "https://$LEM_APP_HOST/healthz" 2>/dev/null)" || code=000
  if [ "$code" = 503 ] && [ "$(head -c 64 "$body" | tr -d '\r\n')" = warning ]; then code=200; fi
  rm -f "$body"
  [ "$code" = 200 ] || { echo "https://$LEM_APP_HOST/healthz (through nginx) answered $code"; return 1; }
  # Record only a healthy observation or the final check after settling.
  if [ "$LEM_DRY_RUN" = 0 ] && [ -n "${2:-}" ] && [ "$(cat "$proof" 2>/dev/null)" != "$start" ]; then
    printf '%s\n' "$start" >"$proof" || echo "cannot record lem-control startup" >&2
  fi
}
lem_healthy() {
  local deadline why rc
  deadline=$(($(lem_now) + LEM_HEALTH_TIMEOUT))
  while :; do
    rc=0
    why="$(lem_health_once "$1")" || rc=$?
    if [ "$rc" = 0 ]; then
      lem_sleep "$LEM_HEALTH_SETTLE"
      why="$(lem_health_once "$1" settled)" && return 0
      echo "$why"
      return 1
    fi
    if [ "$rc" = 2 ] || [ "$(lem_now)" -ge "$deadline" ]; then
      echo "$why"
      return 1
    fi
    lem_sleep 5
  done
}

# The record of a switch: removed when the switch is done. "end=ok" closes
# it, so a record cut short is not intact.
LEM_RECORD_RE="^commit=([0-9a-f]{40})"$'\n'"image=([^[:space:]]+)"$'\n'"previous=([^[:space:]]+)"$'\n'"migrates=(no|yes|maybe)"$'\n'"end=ok$"
lem_record_read() { # SAVE: sets R_COMMIT R_IMAGE R_PREVIOUS R_MIGRATES; fails unless intact
  local c
  R_COMMIT="" R_IMAGE="" R_PREVIOUS="" R_MIGRATES=""
  [ -f "$1/switching" ] && [ ! -L "$1/switching" ] || return 1
  c="$(cat "$1/switching" 2>/dev/null)" || return 1
  [[ "$c" =~ $LEM_RECORD_RE ]] || return 1
  R_COMMIT="${BASH_REMATCH[1]}" R_IMAGE="${BASH_REMATCH[2]}" R_PREVIOUS="${BASH_REMATCH[3]}" R_MIGRATES="${BASH_REMATCH[4]}"
  [[ "$R_IMAGE" =~ $LEM_RE_IMAGE ]] && [[ "$R_PREVIOUS" =~ $LEM_RE_IMAGE ]]
}
lem_record_write() { # SAVE SHA REF PREV MIGRATES: written, then read back
  printf 'commit=%s\nimage=%s\nprevious=%s\nmigrates=%s\nend=ok\n' "$2" "$3" "$4" "$5" | lem_write "$1/switching" || return 1
  lem_record_read "$1" && [ "$R_COMMIT" = "$2" ] && [ "$R_IMAGE" = "$3" ] && [ "$R_PREVIOUS" = "$4" ] && [ "$R_MIGRATES" = "$5" ]
}
lem_record_done() { # SAVE: the switch is over
  rm -f "$1/switching" && return 0
  lem_say "could not remove $1/switching: the next run checks the switch again"
}
lem_record_left() { # SAVE: the switch stays as it is (DOWN); kept for the operator, not resumed
  mv -f "$1/switching" "$1/switching.left" 2>/dev/null ||
    lem_say "could not move $1/switching aside: the next run will find it again"
}

lem_step() { if [ "$LEM_DRY_RUN" = 1 ]; then echo "would: $*"; else lem_say "$*"; fi; }
# lem_deploy SHA REF SAVE BACKUP, BACKUP "always:<path>" or "migration:<path>".
# Returns 0 healthy, 1 refused or failed before the switch (nothing changed),
# and lem_deploy_revert's codes after it.
lem_deploy() {
  local sha="$1" ref="$2" save="$3" backup="$4" prev rev new_s prev_s migrates tree why
  prev="$(lem_env_get LEM_CONTROL_IMAGE)"
  [[ "$prev" =~ $LEM_RE_IMAGE ]] || { echo "$LEM_ENV names no image by digest (LEM_CONTROL_IMAGE=$prev)"; return 1; }
  # Before anything: an instance already unhealthy is not switched (the new
  # commit would be blamed for it), unless the command was told to.
  if ! why="$(lem_health_once "$prev" existing)"; then
    if [ "$LEM_DEPLOY_OVER_DOWN" = 1 ]; then
      lem_say "this instance is not healthy before the switch ($why): deploying over it, as asked"
    else
      echo "this instance is not healthy before the switch ($why): nothing changed, and $sha is not to blame; fix the instance first"
      return 1
    fi
  fi
  why="$(lem_free_ok)" || { echo "not enough disk for a switch: $why; nothing changed"; return 1; }
  lem_step "pull $ref"
  if [ "$LEM_DRY_RUN" != 1 ]; then
    docker pull -q "$ref" >/dev/null 2>&1 || { echo "could not pull $ref"; return 1; }
    rev="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$ref" 2>/dev/null)"
    [ "$rev" = "$sha" ] || { echo "$ref is labelled revision ${rev:-none}, not $sha"; return 1; }
    new_s="$(lem_image_schema "$ref")" prev_s="$(lem_image_schema "$prev")"
    if [ "$new_s" = unknown ] || [ "$prev_s" = unknown ]; then
      migrates=maybe
    elif [ "$new_s" -gt "$prev_s" ]; then
      migrates=yes
    elif [ "$new_s" = "$prev_s" ]; then
      migrates=no
    else
      echo "$ref holds migrations up to $new_s, and the database is at $prev_s at least: it would refuse the database; nothing changed"
      return 1
    fi
    lem_say "schema: the running image holds migrations up to $prev_s, the new one up to $new_s (migrates: $migrates)"
  else
    migrates=maybe
    echo "would: compare the migrations the new image holds (lem-control schema) with the running one's ($prev)"
  fi
  tree="$(mktemp -d)"
  lem_step "fetch the tree of $sha from $LEM_GIT_URL"
  why="$(lem_fetch_tree "$sha" "$tree")" || { rm -rf "$tree"; echo "$why"; return 1; }
  case "$backup" in
    always:*) lem_step "back up the database: lem-backup ${backup#always:}" ;;
    migration:*) [ "$migrates" = no ] || lem_step "back up the database (the image may migrate it): lem-backup ${backup#migration:}" ;;
  esac
  lem_step "keep $LEM_ENV and the bundle $LEM_OPT in $save, and write the record of the switch"
  lem_step "make $LEM_OPT the tree of $sha, then set LEM_CONTROL_IMAGE=$ref, run lem-up"
  lem_step "check: lem-control running with no restart, its listening line, its /healthz; if not, back to $prev only if no migration can have run"
  if [ "$LEM_DRY_RUN" = 1 ]; then
    rm -rf "$tree"
    return 0
  fi
  if [ "${backup%%:*}" = always ] || [ "$migrates" != no ]; then
    "$LEM_OPT/deploy/bin/lem-backup" "${backup#*:}" >&2 && lem_backup_ok "${backup#*:}" ||
      { rm -rf "$tree"; echo "the backup ${backup#*:} failed, or is empty or holds no control.db: nothing changed"; return 1; }
  fi
  # The kept copies, then the record, each checked: until the record is
  # read back intact, nothing of the instance has changed.
  if ! { install -d -m 0700 "$save" &&
    lem_write "$save/lem.env" <"$LEM_ENV" && cmp -s "$LEM_ENV" "$save/lem.env" &&
    tar -C "$LEM_OPT" -cf "$save/bundle.tar.part" . && tar -tf "$save/bundle.tar.part" >/dev/null &&
    mv -f "$save/bundle.tar.part" "$save/bundle.tar" &&
    echo "$sha" | lem_write "$save/for"; }; then
    rm -rf "$tree"
    rm -f "$save/bundle.tar.part"
    echo "could not keep $LEM_ENV and the bundle in $save: nothing changed"
    return 1
  fi
  if ! lem_record_write "$save" "$sha" "$ref" "$prev" "$migrates"; then
    rm -rf "$tree"
    rm -f "$save/switching" "$save/switching.part"
    echo "could not write the record of the switch ($save/switching; a full disk?): nothing changed"
    return 1
  fi
  lem_test_crash record
  # The bundle first, then the image: until lem.env names the new image,
  # nothing can start it.
  if ! why="$(lem_sync_tree "$tree" "$LEM_OPT")"; then
    rm -rf "$tree"
    lem_say "the switch failed before the image changed: $why"
    lem_deploy_revert "$save"
    return
  fi
  rm -rf "$tree"
  lem_test_crash bundle
  if ! lem_env_set LEM_CONTROL_IMAGE "$ref"; then
    lem_say "the switch failed: could not set LEM_CONTROL_IMAGE in $LEM_ENV"
    lem_deploy_revert "$save"
    return
  fi
  lem_test_crash env
  "$LEM_OPT/deploy/bin/lem-up" >&2 || lem_say "lem-up failed"
  lem_test_crash up
  if why="$(lem_healthy "$ref")"; then
    lem_record_done "$save"
    return 0
  fi
  lem_say "UNHEALTHY after switching to $sha: $why"
  lem_deploy_revert "$save"
}

# lem_deploy_resume SAVE: a switch was cut short. If lem.env names the new
# image it is finished (lem-up is idempotent); otherwise lem_deploy_revert.
lem_deploy_resume() {
  local save="$1"
  if ! lem_record_read "$save"; then
    echo unknown
    lem_deploy_revert "$save" >&2
    return
  fi
  echo "$R_COMMIT"
  if [ "$(lem_env_get LEM_CONTROL_IMAGE)" = "$R_IMAGE" ]; then
    lem_say "a switch to $R_COMMIT was cut short after the image was set: finishing it"
    "$LEM_OPT/deploy/bin/lem-up" >&2 || lem_say "lem-up failed"
    if lem_healthy "$R_IMAGE" >/dev/null; then
      lem_say "the switch to $R_COMMIT is finished, healthy"
      lem_record_done "$save"
      return 0
    fi
  fi
  lem_deploy_revert "$save" >&2
}

# lem_deploy_revert SAVE: the image goes back only on positive evidence that
# no migration ran: the record intact, and either lem.env still names the
# previous image or the record says both images hold the same migrations.
# Anything else stays as it is, DOWN. Returns 3 the bundle put back (the image
# never switched), healthy; 4 the image and bundle put back, healthy; 5 left
# as it is (DOWN); 6 put back, or tried to, and unhealthy.
lem_deploy_revert() {
  local save="$1" cur mode tree why
  if ! lem_record_read "$save"; then
    lem_say "DOWN: NOT REVERTED: the record of the switch ($save/switching) is missing or damaged, so nothing proves the database was not migrated. This instance stays as it is. Look at it, then restore by hand if need be (docs/operations/backup-restore.md) with the kept $save/lem.env and $save/bundle.tar."
    [ ! -e "$save/switching" ] || lem_record_left "$save"
    return 5
  fi
  cur="$(lem_env_get LEM_CONTROL_IMAGE)"
  if [ "$cur" = "$R_PREVIOUS" ]; then
    mode=files
  elif [ "$cur" = "$R_IMAGE" ] && [ "$R_MIGRATES" = no ]; then
    mode=image
  else
    lem_say "DOWN: NOT REVERTED: $LEM_ENV names $cur, and the image of $R_COMMIT may have migrated the database (migrates: $R_MIGRATES); the previous image would refuse it. This instance stays on $R_COMMIT. Fix forward, or restore the backup taken before the switch (docs/operations/backup-restore.md) with the kept $save/lem.env and $save/bundle.tar."
    lem_record_left "$save"
    return 5
  fi
  if [ "$mode" = files ]; then
    lem_say "putting back the bundle (the image was never switched from $R_PREVIOUS)"
  else
    lem_say "reverting to $R_PREVIOUS and the kept bundle (both images hold the same migrations)"
  fi
  tree="$(mktemp -d)"
  if ! { tar -C "$tree" -xf "$save/bundle.tar" && why="$(lem_sync_tree "$tree" "$LEM_OPT")"; }; then
    rm -rf "$tree"
    lem_say "DOWN: the bundle could not be put back from $save/bundle.tar: ${why:-}; the record stays, the next run tries again"
    return 6
  fi
  rm -rf "$tree"
  if [ "$mode" = image ]; then
    if ! { lem_write "$LEM_ENV" <"$save/lem.env" && chmod 0600 "$LEM_ENV" && [ "$(lem_env_get LEM_CONTROL_IMAGE)" = "$R_PREVIOUS" ]; }; then
      lem_say "DOWN: $LEM_ENV could not be put back from $save/lem.env; the record stays, the next run tries again"
      return 6
    fi
  fi
  "$LEM_OPT/deploy/bin/lem-up" >&2 || lem_say "lem-up failed"
  lem_record_done "$save"
  if why="$(lem_healthy "$R_PREVIOUS")"; then
    lem_say "back on $R_PREVIOUS: healthy"
    [ "$mode" = files ] && return 3
    return 4
  fi
  lem_say "DOWN: back on $R_PREVIOUS, and it is UNHEALTHY too: $why"
  return 6
}
