#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# Tests of the staging and promotion scripts (deploy/bin/lem-staging-pull,
# lem-promote, lem-deploy.sh, lem-green), run by scripts/test/harness-test.sh
# in its container: CONTAINER ONLY. Everything outside is faked: `docker`
# (the registry, the images' labels, schemas and IDs, lem-control's state
# and its own /healthz), `curl` (GitHub's API, the registry, the health
# checks, staging's page, cosign's download: answers from files, ETags and
# Link headers honoured), `cosign` (which digest is signed by which workflow
# for which commit), the clock; lem-up and lem-backup are the fixture
# bundle's own fakes. git is real: the fixture's commits (main, and a side
# branch) are fetched from a scratch repository, as from GitHub. A power cut
# is the harness's LEM_TEST_CRASH, a full disk its LEM_TEST_FULL (a write to
# /dev/full); both exist only in the harness (lem_test_mode).
#
#   1. the green rule (lem-green judge);
#   2. lem-staging-pull: which commit, what it refuses (both staging
#      marks, the signature, the label), the switch, its record, revert only
#      on evidence that nothing migrated, a power cut at each point, a full
#      disk, an unhealthy instance before the switch, the host's warning,
#      pruning, the disk floor, never backwards (git);
#   3. lem-promote: what it refuses (any staging mark, an unsigned
#      image, a commit not on main, older than production's), --dry-run,
#      a promotion's kept files, a promotion cut short;
#   4. cosign's download, and the seams ignored outside the harness.
# ---------------------------------------------------------------------------

set -uo pipefail

if [ "${LEM_HARNESS_TEST_CONTAINER:-}" != 1 ] || [ ! -f /.dockerenv ] || [ "$(id -u)" = 0 ]; then
  echo "staging-test: runs only in the harness container, as a non-root user (scripts/harness-test.sh)" >&2
  exit 2
fi

REPO=/work/repo
T=/tmp/staging-test
rm -rf "$T"
mkdir -p "$T"
fails=0
ok() { echo "ok   $1"; }
bad() { # the failure, and the last lines of the command under test
  echo "FAIL $1" >&2
  [ ! -s "$T/out" ] || tail -12 "$T/out" | sed "s/^/    | /" >&2
  fails=$((fails + 1))
}
check() { # name, then a command that must succeed
  local name="$1"
  shift
  if "$@"; then ok "$name"; else bad "$name"; fi
}

SBIN="$T/bin"
export FX="$T/fx"
mkdir -p "$SBIN"

# ---- fakes ---------------------------------------------------------------------
# docker: the registry ($FX/registry: pullable references), the local images
# ($FX/local: digests; ID "id-<digest>"), each image's revision label
# ($FX/rev.<digest>) and schema ($FX/schema.<digest>), and lem-control's
# container: the image lem-up last started ($FX/running), its restarts
# ($FX/restarts.<digest>, default 0), its own /healthz (down while
# $FX/appdown.<digest> exists).
cat >"$SBIN/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$FX/docker.log"
running() { img="$(cat "$FX/running")"; echo "${img##*@}"; }
case "$1" in
  pull)
    grep -qxF -- "${!#}" "$FX/registry" 2>/dev/null || { echo "pull: not found" >&2; exit 1; }
    d="${!#}"; grep -qxF "${d##*@}" "$FX/local" || echo "${d##*@}" >>"$FX/local" ;;
  image)
    case "$2" in
      inspect)
        d="${!#}"
        case "$*" in
          *'.Id'*) grep -qxF "${d##*@}" "$FX/local" && echo "id-${d##*@}" || exit 1 ;;
          *) cat "$FX/rev.${d##*@}" 2>/dev/null ;;
        esac ;;
      ls) sed 's/^/id-/' "$FX/local" ;;
      rm) id="${!#}"; grep -vxF "${id#id-}" "$FX/local" >"$FX/local.x"; mv "$FX/local.x" "$FX/local"; echo "rm $id" >>"$FX/removed" ;;
    esac ;;
  run) a=("$@"); d="${a[$#-2]}"; cat "$FX/schema.${d##*@}" 2>/dev/null || exit 125 ;;
  compose)
    case " $* " in
      *" exec "*) [ ! -e "$FX/appdown.$(running)" ] || exit 1 ;;
      *" ps "*) echo cid ;;
    esac ;;
  inspect)
    img="$(cat "$FX/running")"
    echo "true $(cat "$FX/restarts.${img##*@}" 2>/dev/null || echo 0) $img 2026-12-09T00:00:00Z" ;;
  logs) echo '{"level":"INFO","msg":"lem-control: listening","addr":"0.0.0.0:8082"}' ;;
esac
exit 0
EOF
# curl: each URL's answer is $FX/http/<the URL, every other character _>:
# the body (present: 200, else 404), .code, .etag, .headers. A request with
# the answer's ETag in If-None-Match gets 304. Every request is logged.
cat >"$SBIN/curl" <<'EOF'
#!/usr/bin/env bash
out="" hdr="" w="" head=0 url="" inm="" fail=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -D) hdr="$2"; shift ;;
    -w) w="$2"; shift ;;
    -I) head=1 ;;
    -H) case "$2" in If-None-Match:*) inm="${2#If-None-Match: }" ;; esac; shift ;;
    -A | --max-time | --resolve | --retry) shift ;;
    -*) [[ "$1" =~ ^-[a-zA-Z]*f ]] && fail=1 ;;
    *) url="$1" ;;
  esac
  shift
done
echo "$url${inm:+ [If-None-Match]}" >>"$FX/curl.log"
f="$FX/http/$(printf '%s' "$url" | sed 's/[^A-Za-z0-9]/_/g')"
code=404
[ -f "$f" ] && code=200
[ -f "$f.code" ] && code="$(cat "$f.code")"
headers="x-ratelimit-remaining: 50"
[ -f "$f.etag" ] && headers="$headers"$'\n'"etag: $(cat "$f.etag")"
[ -f "$f.headers" ] && headers="$headers"$'\n'"$(cat "$f.headers")"
[ -n "$inm" ] && [ -f "$f.etag" ] && [ "$inm" = "$(cat "$f.etag")" ] && [ "$code" = 200 ] && code=304
[ -z "$hdr" ] || printf 'HTTP/1.1 %s\r\n%s\r\n\r\n' "$code" "$headers" | sed 's/$/\r/' >"$hdr"
if [ "$code" != 304 ] && [ -f "$f" ] && [ "$head" = 0 ]; then
  if [ -n "$out" ]; then cat "$f" >"$out"; else cat "$f"; fi
elif [ -n "$out" ] && [ "$out" != /dev/null ]; then
  : >"$out"
fi
[ -z "$w" ] || printf '%b' "${w//'%{http_code}'/$code}"
[ "$fail" = 1 ] && [ "$code" -ge 400 ] && exit 22
exit 0
EOF
# cosign verify: succeeds only for a line "<reference> <identity> <commit>"
# in $FX/signed, with GitHub's issuer, the repository, main and a push.
cat >"$SBIN/cosign" <<'EOF'
#!/usr/bin/env bash
echo "cosign $*" >>"$FX/cosign.log"
[ "$1" = verify ] || exit 2
id="" iss="" repo="" ref="" sha="" trig=""
while [ $# -gt 1 ]; do
  case "$1" in
    --certificate-identity) id="$2"; shift ;;
    --certificate-oidc-issuer) iss="$2"; shift ;;
    --certificate-github-workflow-repository) repo="$2"; shift ;;
    --certificate-github-workflow-ref) ref="$2"; shift ;;
    --certificate-github-workflow-sha) sha="$2"; shift ;;
    --certificate-github-workflow-trigger) trig="$2"; shift ;;
    --output) shift ;;
  esac
  shift
done
[ "$iss" = https://token.actions.githubusercontent.com ] && [ "$repo" = lem-app/lem ] && [ "$ref" = refs/heads/main ] &&
  [ "$trig" = push ] && grep -qxF -- "$1 $id $sha" "$FX/signed" 2>/dev/null && { echo '[{"critical":{}}]'; exit 0; }
echo "Error: no matching signatures" >&2
exit 1
EOF
chmod +x "$SBIN/docker" "$SBIN/curl" "$SBIN/cosign"
export PATH="$SBIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export LEM_COSIGN="$SBIN/cosign" LEM_TEST=1 LEM_NO_SYSLOG=1
export LEM_GITHUB_API=https://api.test LEM_REGISTRY=https://registry.test
export LEM_HEALTH_TIMEOUT=30 LEM_HEALTH_SETTLE=5
export LEM_TEST_CLOCK="$T/clock"
export LEM_STAGING_MARKER="$T/etc/staging-instance" LEM_COSIGN_DIR="$T/cosign-dir" LEM_COSIGN_URL=https://cosign.test
unset LEM_TEST_CRASH LEM_TEST_FULL LEM_DEPLOY_MIN_FREE_MB

# ---- the fixture: four commits of main, each a whole bundle, and one off main --
# deploy/bin as this checkout has it, with lem-up and lem-backup faked (they
# log, lem-up "starts" the image lem.env names, lem-backup writes a tar
# holding control.db), VERSION naming the commit, and a pins.env pinning the
# fake cosign as the cosign to download.
SRC="$T/src"
mkdir -p "$SRC/deploy/bin"
cp -p "$REPO"/deploy/bin/* "$SRC/deploy/bin/"
cat >"$SRC/deploy/bin/lem-up" <<'EOF'
#!/usr/bin/env bash
img="$(sed -n 's/^LEM_CONTROL_IMAGE=//p' "$LEM_ENV")"
echo "$img" >"$FX/running"
echo "lem-up $img $(cat "$(dirname "$0")/../../VERSION")" >>"$FX/calls"
EOF
cat >"$SRC/deploy/bin/lem-backup" <<'EOF'
#!/usr/bin/env bash
[ ! -e "$1" ] || { echo "lem-backup: $1 exists" >&2; exit 1; }
if [ -e "$FX/backup-empty" ]; then : >"$1"; else
  d="$(mktemp -d)"; echo db >"$d/control.db"; tar -C "$d" -cf "$1" .; rm -rf "$d"
fi
echo "lem-backup $1" >>"$FX/calls"
EOF
chmod +x "$SRC/deploy/bin/lem-up" "$SRC/deploy/bin/lem-backup"
printf 'COSIGN_VERSION=v9.9.9\nCOSIGN_LINUX_AMD64_SHA256=%s\n' "$(sha256sum "$SBIN/cosign" | cut -d' ' -f1)" >"$SRC/deploy/pins.env"
git -C "$SRC" init -q -b main
git -C "$SRC" config user.email test@example.test
git -C "$SRC" config user.name test
git -C "$SRC" config uploadpack.allowAnySHA1InWant true
git -C "$SRC" config uploadpack.allowFilter true
declare -a C D
for n in 1 2 3 4; do
  echo "c$n" >"$SRC/VERSION"
  [ "$n" != 3 ] || echo "removed later" >"$SRC/deploy/only-in-c3"
  [ "$n" != 4 ] || rm -f "$SRC/deploy/only-in-c3"
  git -C "$SRC" add -A
  git -C "$SRC" commit -q -m "c$n"
  C[n]="$(git -C "$SRC" rev-parse HEAD)"
  D[n]="sha256:$(printf '%064d' "$n")"
done
# Commit 5: off main (a branch from commit 2).
git -C "$SRC" checkout -q -b side "${C[2]}"
echo c5 >"$SRC/VERSION"
git -C "$SRC" commit -q -am c5
C[5]="$(git -C "$SRC" rev-parse HEAD)" D[5]="sha256:$(printf '%064d' 5)"
git -C "$SRC" checkout -q main
export LEM_GIT_URL="file://$SRC"
IMG=ghcr.io/lem-app/lem-control
ID="https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main"
NOW=1796800000

# shellcheck source=../../deploy/bin/lem-green
. "$REPO/deploy/bin/lem-green"

fxurl() { echo "$FX/http/$(printf '%s' "$1" | sed 's/[^A-Za-z0-9]/_/g')"; }
RUNS_URL="https://api.test/repos/lem-app/lem/actions/runs?branch=main&per_page=100"
checks_url() { echo "https://api.test/repos/lem-app/lem/commits/$1/check-runs?per_page=100&filter=all"; }

# world STAGING: a fresh instance on commit 1 (image D1, schema 18, healthy):
# its lem.env, its bundle (commit 1's tree), its state, the staging marker
# when STAGING is on; nothing in the API yet.
world() {
  rm -rf "$FX" "$T/opt" "$T/etc" "$T/state" "$T/promote" "$T/keep" "$T/runs.tsv" "$T/cosign-dir"
  mkdir -p "$FX/http" "$T/opt/lem" "$T/etc" "$T/keep"
  : >"$FX/calls"
  : >"$FX/curl.log"
  : >"$FX/signed"
  : >"$FX/registry"
  echo "${D[1]}" >"$FX/local"
  git -C "$SRC" archive "${C[1]}" | tar -x -C "$T/opt/lem"
  cat >"$T/etc/lem.env" <<EOF
LEM_ROLE=cp
LEM_APP_HOST=app.test
LEM_ORIGIN_SUFFIX=frames.test
LEM_TURN_HOST=turn.test
LEM_ACME_EMAIL=ops@example.test
LEM_ACME_SERVER=https://acme.test/directory
LEM_CERT_WARN_DAYS=14
LEM_DISK_WARN_PCT=80
LEM_MAINTENANCE_CALENDAR="Sun *-*-* 03:00:00"
LEM_SIGNUP=allowlist
LEM_PROVIDERS=google
LEM_GOOGLE_CLIENT_ID=client.test
LEM_AWS_HOSTED_ZONE_ID=ZTEST1234
LEM_STAGING=$1
LEM_STAGING_URL=https://staging.test
LEM_CONTROL_IMAGE=$IMG@${D[1]}
EOF
  chmod 0600 "$T/etc/lem.env"
  [ "$1" != on ] || { echo app.test >"$LEM_STAGING_MARKER"; chmod 0644 "$LEM_STAGING_MARKER"; }
  echo "$IMG@${D[1]}" >"$FX/running"
  echo 18 >"$FX/schema.${D[1]}"
  echo "${C[1]}" >"$FX/rev.${D[1]}"
  mkdir -p "$T/state"
  printf 'commit=%s\nimage=%s\n' "${C[1]}" "$IMG@${D[1]}" >"$T/state/state"
  echo "$NOW" >"$LEM_TEST_CLOCK"
  echo '{"token":"t0k"}' >"$(fxurl "https://registry.test/token?scope=repository:lem-app/lem-control:pull&service=ghcr.io")"
  : >"$(fxurl https://app.test/healthz)"
  SUITE=1000 CHECK=5000
}
export LEM_ENV="$T/etc/lem.env" LEM_STAGING_STATE="$T/state" LEM_PROMOTE_STATE="$T/promote" LEM_PROMOTE_KEEP="$T/keep"

# shards_of WORKFLOW: the jobs its run holds beside the ones lem-green names.
shards_of() {
  case "$1" in
    go.yml) printf '%s\n' go 'go (tmux 3.8)' 'go (tmux 3.2a)' ;;
    e2e.yml) printf '%s\n' 'e2e (chromium:1/4)' 'e2e (cut)' ;;
    runtime-e2e.yml) printf '%s\n' 'runtime-e2e (webkit 1/2)' 'runtime-e2e (firefox 1/2)' ;;
    bundle.yml) printf '%s\n' 'bundle (part 1)' 'bundle (part 2)' ;;
  esac
}
# api N STATE: commit N's runs (in $T/runs.tsv) and its check runs. STATE:
# green; red (go.yml failed); pending (e2e.yml running); jobred (every run
# green, a job of go.yml failed); nopub (no image published).
api() {
  local n="$1" st="$2" sha="${C[$1]}" wf suite jobs status concl c j checks="$T/checks.tsv"
  local created="2026-12-09T0$n:00:00Z"
  : >"$checks"
  while IFS='|' read -r wf suite jobs; do
    SUITE=$((SUITE + 1)) status=completed concl=success
    [ "$st" = red ] && [ "$wf" = go.yml ] && concl=failure
    [ "$st" = pending ] && [ "$wf" = e2e.yml ] && status=in_progress concl=""
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t1\n' ".github/workflows/$wf" "$SUITE" "$status" "$concl" "$created" push "$sha" >>"$T/runs.tsv"
    IFS=';' read -ra js <<<"$jobs"
    mapfile -t -O "${#js[@]}" js < <(shards_of "$wf")
    for j in "${js[@]}"; do
      c=success
      [ "$st" = jobred ] && [ "$j" = "go (tmux 3.2a)" ] && c=failure
      CHECK=$((CHECK + 1))
      printf '%s\t%s\t%s\t%s\n' "$SUITE" "$j" "$c" "$CHECK" >>"$checks"
    done
    # A reusable workflow's run on a push starts with its reuse job.
    if [ "$suite" != - ]; then
      CHECK=$((CHECK + 1))
      printf '%s\treuse / tested on its pull request? (%s)\tsuccess\t%s\n' "$SUITE" "$suite" "$CHECK" >>"$checks"
    fi
  done < <(lem_green_want)
  if [ "$st" != nopub ]; then
    SUITE=$((SUITE + 1))
    printf '%s\t%s\tcompleted\tsuccess\t%s\tpush\t%s\t1\n' .github/workflows/publish-main.yml "$SUITE" "$created" "$sha" >>"$T/runs.tsv"
  fi
  checks_json "$checks" >"$(fxurl "$(checks_url "$sha")")"
  # The list of main's runs, and the runs on this commit (lem-promote's).
  runs_json "$T/runs.tsv" >"$(fxurl "$RUNS_URL")"
  echo '"etag-runs"' >"$(fxurl "$RUNS_URL").etag"
  grep -F "$sha" "$T/runs.tsv" | runs_json - >"$(fxurl "https://api.test/repos/lem-app/lem/actions/runs?head_sha=$sha&per_page=100")"
}
checks_json() {
  jq -R -s '{check_runs: [split("\n")[] | select(. != "") | split("\t")
    | {check_suite: {id: (.[0] | tonumber)}, name: .[1], conclusion: (if .[2] == "" then null else .[2] end), id: (.[3] | tonumber)}]}' "$1"
}
runs_json() {
  jq -R -s '{workflow_runs: [split("\n")[] | select(. != "") | split("\t")
    | {path: .[0], check_suite_id: (.[1] | tonumber), status: .[2], conclusion: (if .[3] == "" then null else .[3] end),
       created_at: .[4], event: .[5], head_sha: .[6], run_attempt: (.[7] | tonumber)}]}' "$1"
}
# image N [DIGEST]: commit N's image published as DIGEST (default D[N]),
# pullable, labelled, its schema 18, signed by publish-main.yml for it.
image() {
  local n="$1" d="${2:-${D[$1]}}"
  : >"$(fxurl "https://registry.test/v2/lem-app/lem-control/manifests/main-${C[$n]}")"
  echo "docker-content-digest: $d" >"$(fxurl "https://registry.test/v2/lem-app/lem-control/manifests/main-${C[$n]}").headers"
  echo "$IMG@$d" >>"$FX/registry"
  echo "${C[$n]}" >"$FX/rev.$d"
  echo 18 >"$FX/schema.$d"
  echo "$IMG@$d $ID ${C[$n]}" >>"$FX/signed"
}
# on N: the instance runs commit N's image (and tree) instead of commit 1's.
on() {
  sed -i "s|^LEM_CONTROL_IMAGE=.*|LEM_CONTROL_IMAGE=$IMG@${D[$1]}|" "$T/etc/lem.env"
  echo "$IMG@${D[$1]}" >"$FX/running"
  echo "${D[$1]}" >>"$FX/local"
  echo "${C[$1]}" >"$FX/rev.${D[$1]}"
  echo 18 >"$FX/schema.${D[$1]}"
  rm -rf "$T/opt/lem" && mkdir -p "$T/opt/lem" && git -C "$SRC" archive "${C[$1]}" | tar -x -C "$T/opt/lem"
}
pull() { "$T/opt/lem/deploy/bin/lem-staging-pull" "$@" >"$T/out" 2>&1; }
env_image() { sed -n 's/^LEM_CONTROL_IMAGE=//p' "$T/etc/lem.env"; }
version() { cat "$T/opt/lem/VERSION"; }
state() { sed -n "s/^$1=//p" "$T/state/state"; }
unchanged() { # the instance is as world left it: commit 1, nothing started
  [ "$(env_image)" = "$IMG@${D[1]}" ] && [ "$(version)" = c1 ] && ! grep -q '^lem-up' "$FX/calls" &&
    ! grep -q '^docker pull' "$FX/docker.log" 2>/dev/null && [ "$(state commit)" = "${C[1]}" ]
}
deployed() { # N: commit N's image and tree in place, started, recorded
  [ "$(env_image)" = "$IMG@${D[$1]}" ] && [ "$(version)" = "c$1" ] && [ "$(cat "$FX/running")" = "$IMG@${D[$1]}" ] &&
    [ "$(state commit)" = "${C[$1]}" ] && [ "$(state status)" = ok ]
}
never_back() { ! grep -q "^lem-up $IMG@${D[1]}" "$FX/calls" && [ "$(env_image)" = "$IMG@${D[2]}" ]; }
fails_with() { ! "$@"; }
asked_nothing() { [ ! -s "$FX/curl.log" ]; }
untouched() { # commit 1's image and tree, nothing started, recorded on commit 1 (a pull allowed)
  [ "$(env_image)" = "$IMG@${D[1]}" ] && [ "$(version)" = c1 ] && ! grep -q '^lem-up' "$FX/calls" && [ "$(state commit)" = "${C[1]}" ]
}
refused() { [ "$RC" != 0 ] && grep -q -- "$1" "$T/out" && untouched; }
staging_ready() { world on; api 2 green; image 2; } # commit 2: green, published, signed

# ---- 1. the green rule -------------------------------------------------------------
world on
api 2 green
api 3 red
api 4 pending
lg() { (LEM_GREEN_JOBS="$T/jobs.tsv" && lem_green_judge "$1" "$T/runs.tsv" lem_green_jobs_file 2>/dev/null); }
jq -r '.check_runs[] | [(.check_suite.id | tostring), .name, (.conclusion // "-"), (.id | tostring)] | @tsv' "$(fxurl "$(checks_url "${C[2]}")")" >"$T/jobs.tsv"
check "green rule: every workflow and job green is green" lg "${C[2]}"
check "green rule: a failed workflow is not green" fails_with lg "${C[3]}"
check "green rule: a workflow still running is not green" fails_with lg "${C[4]}"
check "green rule: a commit with no runs is not green" fails_with lg "${C[1]}"
# A suite main's run skipped (reuse.yml): counted only on all three clauses.
# lgx JOBS RUNS: the rule on commit 2 with those files.
lgx() { (LEM_GREEN_JOBS="$1" && lem_green_judge "${C[2]}" "$2" lem_green_jobs_file 2>/dev/null); }
key_of() { awk -F'\t' -v w=".github/workflows/$1" -v s="${C[2]}" '$1 == w && $7 == s {print $2}' "$T/runs.tsv"; }
GO="$(key_of go.yml)" E2E="$(key_of e2e.yml)" DASH="$(key_of dashboard.yml)"
# skip KEY JOB...: those jobs of that run skipped instead of run.
skip() {
  local k="$1" j
  shift
  cp "$T/jobs.tsv" "$T/jobs.skip"
  for j in "$@"; do
    awk -F'\t' -v OFS='\t' -v k="$k" -v j="$j" '$1 == k && $2 == j {$3 = "skipped"} {print}' "$T/jobs.skip" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.skip"
  done
}
skip "$GO" go "go (tmux 3.8)" "go (tmux 3.2a)"
check "reused suite: go.yml skipped on main's first attempt, every other attempt green, is green" lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$E2E" "e2e (chromium:1/4)"
check "reused suite: a skipped job of e2e.yml (suite -: never reused) is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$DASH" dashboard
check "reused suite: dashboard.yml skipped (suite -) is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$GO" go "go (tmux 3.8)" "go (tmux 3.2a)"
awk -F'\t' -v OFS='\t' -v k="$GO" '$2 == k {$8 = 2} {print}' "$T/runs.tsv" >"$T/runs.a2"
check "reused suite: skipped in run attempt 2 is not green" fails_with lgx "$T/jobs.skip" "$T/runs.a2"
awk -F'\t' -v OFS='\t' -v k="$GO" '$2 == k {$8 = "-"} {print}' "$T/runs.tsv" >"$T/runs.a0"
check "reused suite: skipped in a run of unknown attempt is not green" fails_with lgx "$T/jobs.skip" "$T/runs.a0"
skip "$GO" "go (tmux 3.8)" "go (tmux 3.2a)"
printf '%s\tgo\tfailure\t4000\n' "$GO" >>"$T/jobs.skip"
check "reused suite: skipped beside a job with an attempt that failed (its latest green) is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$GO" "go (tmux 3.8)"
awk -F'\t' -v OFS='\t' -v k="$GO" '$1 == k && $2 == "go (tmux 3.2a)" {$3 = "cancelled"} {print}' "$T/jobs.skip" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.skip"
check "reused suite: skipped beside a cancelled job is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$GO" "go (tmux 3.8)"
awk -F'\t' -v OFS='\t' -v k="$GO" '$1 == k && $2 == "go (tmux 3.8)" {$3 = "neutral"} {print}' "$T/jobs.skip" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.skip"
check "reused suite: a job of an unknown conclusion is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
# A matrix skipped whole is never expanded: GitHub lists one job under the
# unexpanded name (a main run whose runtime-e2e.yml was reused).
# mskip KEY NAME CONCLUSION: that run's jobs, but its reuse job and its
# verdict, replaced by that one job.
RT="$(key_of runtime-e2e.yml)"
RT_TPL='runtime-e2e (${{ matrix.engine }} ${{ matrix.shard }}/2)'
mskip() {
  awk -F'\t' -v k="$1" '$1 != k || $2 ~ /^reuse \/ / || $2 ~ / verdict$/' "$T/jobs.tsv" >"$T/jobs.skip"
  printf '%s\t%s\t%s\t5000\n' "$1" "$2" "$3" >>"$T/jobs.skip"
}
mskip "$RT" "$RT_TPL" success
check "reused suite: an unexpanded matrix job concluding success is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$RT" "$RT_TPL" success
awk -F'\t' -v OFS='\t' -v k="$RT" '$2 == k {$8 = 2} {print}' "$T/runs.tsv" >"$T/runs.rt2"
check "reused suite: an unexpanded matrix job concluding success in run attempt 2 is not green" \
  fails_with lgx "$T/jobs.skip" "$T/runs.rt2"
mskip "$E2E" 'e2e (${{ matrix.lanes }})' success
check "reused suite: e2e.yml's unexpanded matrix job concluding success (suite -) is not green" \
  fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$RT" "$RT_TPL" cancelled
check "reused suite: an unexpanded matrix job cancelled is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$RT" "$RT_TPL" ""
check "reused suite: an unexpanded matrix job of no conclusion is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
cp "$T/jobs.tsv" "$T/jobs.skip"
printf '%s\t%s\tfailure\t5000\n' "$RT" "$RT_TPL" >>"$T/jobs.skip"
check "reused suite: every job green beside its unexpanded matrix job that failed is not green" \
  fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$RT" "$RT_TPL" skipped
awk -F'\t' -v OFS='\t' -v k="$RT" '$1 == k && $2 ~ /^reuse \/ / {$3 = "failure"} {print}' "$T/jobs.skip" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.skip"
check "reused suite: a matrix skipped whole when its reuse job failed is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$RT" "$RT_TPL" skipped
awk -F'\t' -v k="$RT" '!($1 == k && $2 ~ /^reuse \/ /)' "$T/jobs.skip" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.skip"
check "reused suite: a matrix skipped whole with no reuse job is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$RT" "$RT_TPL" skipped
check "reused suite: runtime-e2e.yml's matrix skipped whole (one unexpanded job) on main's first attempt is green" \
  lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$RT" "$RT_TPL" skipped
awk -F'\t' -v OFS='\t' -v k="$RT" '$2 == k {$8 = 2} {print}' "$T/runs.tsv" >"$T/runs.a2"
check "reused suite: a matrix skipped whole in run attempt 2 is not green" fails_with lgx "$T/jobs.skip" "$T/runs.a2"
mskip "$RT" "$RT_TPL" failure
check "reused suite: an unexpanded matrix job that failed is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$RT" "$RT_TPL" skipped
printf '%s\truntime-e2e (webkit 1/2)\tfailure\t4999\n' "$RT" >>"$T/jobs.skip"
check "reused suite: a matrix skipped whole beside an attempt of one of its jobs that failed is not green" \
  fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
mskip "$E2E" 'e2e (${{ matrix.lanes }})' skipped
check "reused suite: e2e.yml's matrix skipped whole (suite -) is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
# Each suite is read by its verdict: one missing, skipped or red is not
# green, whatever its shards say, and so is a run from before the verdicts.
# verdict KEY CONCLUSION (- drops it) [SHARDS' CONCLUSION]: that run's verdict, and its shards.
verdict() {
  awk -F'\t' -v OFS='\t' -v k="$1" -v c="$2" -v s="${3:-}" '
    $1 == k && $2 ~ / verdict$/ {if (c == "-") next; $3 = c}
    $1 == k && s != "" && $2 !~ / verdict$/ && $2 !~ /^reuse \/ / {$3 = s}
    {print}' "$T/jobs.tsv" >"$T/jobs.v"
}
verdict "$GO" success skipped
check "verdicts: go.yml reused (its shards skipped, its verdict green) on main's first attempt is green" lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" -
check "verdicts: go.yml's verdict missing, every shard green, is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" skipped skipped
check "verdicts: go.yml's verdict skipped with its shards on a proven reuse is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$RT" skipped
check "verdicts: runtime-e2e.yml's verdict skipped, every shard green, is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" failure
check "verdicts: go.yml's verdict failed, every shard green, is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" cancelled
check "verdicts: go.yml's verdict cancelled is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" -
awk -F'\t' -v OFS='\t' -v k="$GO" '$1 == k && $2 == "go (tmux 3.8)" {$3 = "failure"} {print}' "$T/jobs.v" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.v"
check "verdicts: a shard of go.yml failed and no verdict (a run from before them) is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" success
awk -F'\t' -v OFS='\t' -v k="$GO" '$1 == k && $2 == "go (tmux 3.8)" {$3 = "failure"} {print}' "$T/jobs.v" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.v"
check "verdicts: a shard of go.yml failed beside its verdict green is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$E2E" success skipped
check "verdicts: e2e.yml's shards skipped beside its verdict green (suite -) is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
# A schedule or manual run skips the reuse caller job: GitHub records it as
# one job named `reuse`, which is not a suite job skipped.
# sched [JOB CONCLUSION]: go.yml's run a schedule's, its reuse job that one skipped job, and JOB so.
sched() {
  awk -F'\t' -v OFS='\t' -v k="$GO" -v j="${1:-}" -v c="${2:-}" '
    $1 == k && $2 ~ /^reuse \/ / {$2 = "reuse"; $3 = "skipped"}
    $1 == k && j != "" && $2 == j {$3 = c}
    {print}' "$T/jobs.tsv" >"$T/jobs.s"
  awk -F'\t' -v OFS='\t' -v k="$GO" '$2 == k {$6 = "schedule"} {print}' "$T/runs.tsv" >"$T/runs.s"
}
sched
check "schedule: go.yml's run with \`reuse\` skipped, every shard and its verdict green, is green" lgx "$T/jobs.s" "$T/runs.s"
sched "go (tmux 3.8)" skipped
check "schedule: ... with a shard skipped is not green" fails_with lgx "$T/jobs.s" "$T/runs.s"
sched "go verdict" skipped
check "schedule: ... with its verdict skipped is not green" fails_with lgx "$T/jobs.s" "$T/runs.s"
cp "$T/jobs.tsv" "$T/jobs.rerun"
printf '%s\tgo (tmux 3.8)\tfailure\t3999\n' "$GO" >>"$T/jobs.rerun"
check "green rule: a job whose older attempt failed and newest (highest id) passed is green" lgx "$T/jobs.rerun" "$T/runs.tsv"
printf '%s\tgo (tmux 3.2a)\tfailure\t9999\n' "$GO" >>"$T/jobs.rerun"
check "green rule: a job whose newest attempt failed is not green" fails_with lgx "$T/jobs.rerun" "$T/runs.tsv"
grep -v $'\tgo verdict\t' "$T/jobs.tsv" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.tsv"
check "green rule: a run green without its verdict is not green" fails_with lg "${C[2]}"
sed -i 's/\tpush\t/\tpull_request\t/' "$T/runs.tsv"
check "green rule: a pull request's runs never count" fails_with lg "${C[2]}"

# ---- 2. lem-staging-pull ---------------------------------------------------------
# Refusals: both staging marks are needed, lem.env's own line and the marker.
world off
api 2 green
image 2
echo app.test >"$LEM_STAGING_MARKER"
pull
RC=$?
check "without LEM_STAGING=on in lem.env (the marker there), lem-staging-pull refuses" refused "does not say LEM_STAGING=on"
check "... and asks nothing" asked_nothing

staging_ready
sed -i '/^LEM_STAGING=/d' "$T/etc/lem.env"
LEM_STAGING=on pull
RC=$?
check "LEM_STAGING=on from the caller's environment does not count (lem.env has no line)" refused "does not say LEM_STAGING=on"
check "... and asks nothing" asked_nothing

staging_ready
rm -f "$LEM_STAGING_MARKER"
pull
RC=$?
check "LEM_STAGING=on without the staging marker: refused" refused "there is no staging marker"
check "... and asks nothing" asked_nothing

staging_ready
echo app.lem.gg >"$LEM_STAGING_MARKER"
pull
RC=$?
check "a staging marker naming another host: refused" refused "does not name this host"
check "... and asks nothing" asked_nothing

world on
api 2 green
api 3 red
image 2
image 3
pull
check "newest green: exits 0" test "$?" = 0
check "newest green: the red newest commit skipped, commit 2 deployed (image, tree, state)" deployed 2
check "newest green: verified for commit 2 with publish-main.yml's identity" \
  grep -qF -- "--certificate-identity $ID --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-github-workflow-repository lem-app/lem --certificate-github-workflow-ref refs/heads/main --certificate-github-workflow-sha ${C[2]} --certificate-github-workflow-trigger push --output json $IMG@${D[2]}" "$FX/cosign.log"
check "newest green: pulled by digest" grep -qx "docker pull -q $IMG@${D[2]}" "$FX/docker.log"
check "newest green: no backup (both images hold the same migrations)" bash -c '! grep -q "^lem-backup" "$1"' _ "$FX/calls"
check "newest green: no record of the switch left" test ! -e "$T/state/previous/switching"
check "status: names the commit running" bash -c '"$1" status | grep -q "^commit: *$2"' _ "$T/opt/lem/deploy/bin/lem-staging-pull" "${C[2]}"
: >"$FX/curl.log"
pull
check "unchanged: a second run changes nothing" deployed 2
check "unchanged: main's runs asked again with If-None-Match (304)" grep -qF "$RUNS_URL [If-None-Match]" "$FX/curl.log"
check "unchanged: at most two API requests" test "$(grep -c '^https://api.test/' "$FX/curl.log")" -le 2

world on
api 2 pending
image 2
pull
check "pending: a commit whose runs have not finished is not deployed" unchanged
world on
api 2 red
api 3 jobred
api 4 nopub
image 2
image 3
pull
check "no green commit: exits 0" test "$?" = 0
check "no green commit: nothing changes" unchanged
check "no green commit: the commit green but for one job was judged by its jobs" grep -qF "commits/${C[3]}/check-runs" "$FX/curl.log"
check "no green commit: a commit with no image published is not a candidate" bash -c '! grep -qF "main-$1" "$2"' _ "${C[4]}" "$FX/curl.log"

staging_ready
# The jobs on two pages: page 1 lacks one job, page 2 holds it (green).
p1="$(fxurl "$(checks_url "${C[2]}")")"
jq '{check_runs: [.check_runs[] | select(.name == "go verdict")]}' "$p1" >"$(fxurl "$(checks_url "${C[2]}")&page=2")"
jq '{check_runs: [.check_runs[] | select(.name != "go verdict")]}' "$p1" >"$p1.x" && mv "$p1.x" "$p1"
echo "link: <$(checks_url "${C[2]}")&page=2>; rel=\"next\"" >"$p1.headers"
pull
check "jobs on a second page (Link: next) are read: commit 2 deployed" deployed 2

staging_ready
echo 403 >"$(fxurl "$RUNS_URL").code"
pull
RC=$?
check "GitHub's API refusing (403): fails closed, nothing changes" bash -c '[ "$1" = 1 ] && [ -n "$(sed -n "s/^last_error=//p" "$2")" ]' _ "$RC" "$T/state/state"
check "GitHub's API refusing (403): ... the instance" unchanged

staging_ready
: >"$FX/signed"
pull
RC=$?
check "an image with no signature is refused (exit 1)" test "$RC" = 1
check "... and nothing changes" unchanged
check "... the error is kept for status" bash -c '[[ "$(sed -n "s/^last_error=//p" "$1")" == *"is not signed by"* ]]' _ "$T/state/state"

staging_ready
echo "$IMG@${D[2]} https://github.com/lem-app/lem/.github/workflows/other.yml@refs/heads/main ${C[2]}" >"$FX/signed"
pull
RC=$?
check "an image signed by another workflow is refused" test "$RC" = 1
check "... nothing changes" unchanged

staging_ready
# The tag moved to a digest nobody signed (D9); commit 2's signed D2 is elsewhere.
echo "docker-content-digest: sha256:$(printf '%064d' 9)" >"$(fxurl "https://registry.test/v2/lem-app/lem-control/manifests/main-${C[2]}").headers"
echo "$IMG@sha256:$(printf '%064d' 9)" >>"$FX/registry"
pull
check "a tag naming an unsigned digest is refused (exit 1)" test "$?" = 1
check "... nothing pulled, nothing changes" unchanged

staging_ready
echo "${C[3]}" >"$FX/rev.${D[2]}"
pull
check "an image labelled with another commit is refused, nothing switched" bash -c '[ "$1" = 1 ] && [ "$(sed -n "s/^LEM_CONTROL_IMAGE=//p" "$2")" = "$3" ]' _ "$?" "$T/etc/lem.env" "$IMG@${D[1]}"

staging_ready
echo 17 >"$FX/schema.${D[2]}"
pull
RC=$?
check "a new image holding fewer migrations than the running one is refused" refused "it would refuse the database"

# Health: lem-control's own, apart from the host's.
staging_ready
touch "$FX/appdown.${D[1]}"
pull
RC=$?
check "unhealthy BEFORE the switch: refused, the new commit not blamed" refused "not healthy before the switch"
check "unhealthy before the switch: commit 2 is tried again later (not marked failed)" test -z "$(state failed)"

staging_ready
echo warning >"$(fxurl https://app.test/healthz)"
echo 503 >"$(fxurl https://app.test/healthz).code"
pull
check "the host self-check's 503 \"warning\" is not lem-control's health: commit 2 deployed" deployed 2

staging_ready
echo 1 >"$FX/restarts.${D[2]}"
pull
check "unhealthy, no migration: exit 1" test "$?" = 1
check "unhealthy, no migration: reverted to image 1 and commit 1's tree" \
  bash -c '[ "$1" = "$2" ] && [ "$3" = c1 ] && [ "$(cat "$4")" = "$2" ]' _ "$(env_image)" "$IMG@${D[1]}" "$(version)" "$FX/running"
check "unhealthy, no migration: lem-up ran twice (the switch, the revert)" test "$(grep -c '^lem-up' "$FX/calls")" = 2
check "unhealthy, no migration: still recorded on commit 1, commit 2 not tried again" \
  bash -c '[ "$1" = "$2" ] && [[ "$3" == *"$4"* ]]' _ "$(state commit)" "${C[1]}" "$(state failed)" "${C[2]}"
: >"$FX/calls"
pull
check "unhealthy, no migration: the next run leaves the failed commit alone" bash -c '! grep -q "^lem-up" "$1"' _ "$FX/calls"

staging_ready
echo 19 >"$FX/schema.${D[2]}"
echo 1 >"$FX/restarts.${D[2]}"
pull
check "unhealthy after a migration: exit 1" test "$?" = 1
check "unhealthy after a migration: backed up first" grep -q "^lem-backup $T/state/backups/lem-control-pre-${C[2]:0:7}.tar" "$FX/calls"
check "unhealthy after a migration: NOT reverted (image 2, commit 2's tree)" never_back
check "unhealthy after a migration: lem-up ran once" test "$(grep -c '^lem-up' "$FX/calls")" = 1
check "unhealthy after a migration: status says DOWN" bash -c '[[ "$1" == *"DOWN after a migration"* ]]' _ "$(state status)"

staging_ready
rm -f "$FX/schema.${D[2]}"
echo 1 >"$FX/restarts.${D[2]}"
pull
check "an image whose schema is unknown: backed up first" grep -q "^lem-backup" "$FX/calls"
check "an image whose schema is unknown, unhealthy: NOT reverted" never_back

staging_ready
echo 19 >"$FX/schema.${D[2]}"
touch "$FX/backup-empty"
pull
RC=$?
check "an empty backup is refused before the switch" refused "holds no control.db"

world on
api 3 green
api 4 green
image 3
image 4
echo 19 >"$FX/schema.${D[4]}"
echo stray >"$T/opt/lem/deploy/stray"
echo "sha256:$(printf '%064d' 8)" >>"$FX/local"
pull
check "a migration, healthy: deployed" deployed 4
check "a migration, healthy: backed up first" grep -q "^lem-backup" "$FX/calls"
check "a migration, healthy: a file not in commit 4's tree is gone from the bundle" test ! -e "$T/opt/lem/deploy/stray"
check "prune: an older image of lem-control removed, by ID" grep -qx "rm id-sha256:$(printf '%064d' 8)" "$FX/removed"
check "prune: the running and the previous image kept" bash -c 'grep -qx "$2" "$1" && grep -qx "$3" "$1"' _ "$FX/local" "${D[4]}" "${D[1]}"

staging_ready
LEM_DEPLOY_MIN_FREE_MB=9999999 pull
RC=$?
check "under the free-disk floor: refused, nothing changes" refused "not enough disk"

# Never backwards: staging runs commit 3; commit 2 (green, newer in the API's
# list) is older in main's history.
world on
api 2 green
image 2
on 3
pull
check "never backwards: commit 2 is not deployed over commit 3 (git's history)" \
  bash -c '[ "$1" = 0 ] && [ "$(sed -n "s/^LEM_CONTROL_IMAGE=//p" "$2")" = "$3" ] && grep -q "not a later commit" "$4"' _ "$?" "$T/etc/lem.env" "$IMG@${D[3]}" "$T/out"

staging_ready
flock -n "$T/state/lock" sleep 20 &
holder=$!
for _ in $(seq 50); do flock -n "$T/state/lock" true 2>/dev/null || break; sleep 0.1; done
pull
check "lock: a second run waits for nothing, exits 0" test "$?" = 0
check "lock: ... and asks nothing" asked_nothing
check "lock: ... and changes nothing" unchanged
kill "$holder" 2>/dev/null
wait "$holder" 2>/dev/null

# The record of the switch: written and read back first; a full disk stops
# everything before anything changes.
staging_ready
LEM_TEST_FULL=switching pull
RC=$?
check "the record of the switch cannot be written (full disk): refused, nothing changed" refused "could not write the record"
check "... no record, no half record" bash -c '[ ! -e "$1/switching" ] && [ ! -e "$1/switching.part" ]' _ "$T/state/previous"

# A power cut after lem.env names the new image, then the boot's lem-up
# (lem-stack.service) runs it, and it migrates; unhealthy. Never swapped back.
staging_ready
echo 19 >"$FX/schema.${D[2]}"
echo 1 >"$FX/restarts.${D[2]}"
LEM_TEST_CRASH=env pull
check "power cut after the image was set: the run died there" bash -c '[ "$1" = "$2" ] && [ -f "$3/switching" ]' _ "$(env_image)" "$IMG@${D[2]}" "$T/state/previous"
"$T/opt/lem/deploy/bin/lem-up" # the boot
pull
check "power cut after the image was set, the boot ran it (migrates): NOT swapped back" never_back
check "... said DOWN, and the record set aside" \
  bash -c '[[ "$1" == *DOWN* ]] && [ -f "$2/switching.left" ] && [ ! -e "$2/switching" ]' _ "$(state status)" "$T/state/previous"
check "power cut: status names the commit left running (commit 2)" test "$(state commit)" = "${C[2]}"

staging_ready
echo 1 >"$FX/restarts.${D[2]}"
LEM_TEST_CRASH=env pull
"$T/opt/lem/deploy/bin/lem-up"
pull
check "power cut after the image was set, same migrations, unhealthy: swapped back (the evidence)" \
  bash -c '[ "$1" = "$2" ] && [ "$3" = c1 ] && [ "$4" = reverted ]' _ "$(env_image)" "$IMG@${D[1]}" "$(version)" "$(state status)"

staging_ready
echo 19 >"$FX/schema.${D[2]}"
LEM_TEST_CRASH=bundle pull
"$T/opt/lem/deploy/bin/lem-up" # the boot: lem.env still names image 1
pull
check "power cut before the image was set: the bundle put back, then commit 2 deployed" deployed 2
check "power cut before the image was set: ... not marked failed" test -z "$(state failed)"

staging_ready
echo 19 >"$FX/schema.${D[2]}"
LEM_TEST_CRASH=env pull
"$T/opt/lem/deploy/bin/lem-up"
echo 1 >"$FX/restarts.${D[2]}"
printf 'commit=%s\nimage=%s\nprevious=%s\nmigrates=no\n' "${C[2]}" "$IMG@${D[2]}" "$IMG@${D[1]}" >"$T/state/previous/switching"
pull
check "a record cut short (no end=ok), even saying migrates=no: NOT swapped back" never_back

world on
api 2 green
image 2
# A run cut short after lem-up started image 2 (healthy): the next one keeps it.
mkdir -p "$T/state/previous"
cp "$T/etc/lem.env" "$T/state/previous/lem.env"
tar -C "$T/opt/lem" -cf "$T/state/previous/bundle.tar" .
printf 'commit=%s\nimage=%s\nprevious=%s\nmigrates=no\nend=ok\n' "${C[2]}" "$IMG@${D[2]}" "$IMG@${D[1]}" >"$T/state/previous/switching"
sed -i "s|^LEM_CONTROL_IMAGE=.*|LEM_CONTROL_IMAGE=$IMG@${D[2]}|" "$T/etc/lem.env"
echo "$IMG@${D[2]}" >"$FX/running"
pull
check "cut short, healthy: the switch is finished and recorded" bash -c '[ "$1" = "$2" ] && [ ! -e "$3" ]' _ "$(state commit)" "${C[2]}" "$T/state/previous/switching"

# ---- 3. lem-promote ---------------------------------------------------------------
promote() { "$T/opt/lem/deploy/bin/lem-promote" "$@" >"$T/out" 2>&1; }
staging_runs() { # N MINUTES [HOST]: staging's page says it runs commit N's image since MINUTES ago
  local h="${3:-staging.test}"
  echo "<!doctype html><meta name=\"lem-staging\" content=\"${C[$1]} ${D[$1]} $(date -u -d "@$((NOW - $2 * 60))" +%Y-%m-%dT%H:%M:%SZ)\">" \
    >"$(fxurl "https://$h/")"
  : >"$(fxurl "https://$h/healthz")"
}
pworld() { # production on commit 1; commit 2 green, signed, run by staging for 45 minutes
  world off
  api 2 green
  image 2
  staging_runs 2 45
}

pworld
sed -i 's/^LEM_STAGING=off/LEM_STAGING=on/' "$T/etc/lem.env"
promote "${C[2]}"
RC=$?
check "promote refuses where lem.env says LEM_STAGING=on" refused "says LEM_STAGING=on: this is the staging instance"
check "... and asks nothing" asked_nothing

pworld
echo app.test >"$LEM_STAGING_MARKER"
promote "${C[2]}"
RC=$?
check "promote refuses where the staging marker exists" refused "exists: this is the staging instance"
check "... and asks nothing" asked_nothing

pworld
sed -i 's|^LEM_STAGING_URL=.*|LEM_STAGING_URL=https://app.test|' "$T/etc/lem.env"
staging_runs 2 45 app.test
promote "${C[2]}"
RC=$?
check "promote refuses where LEM_APP_HOST is staging's host" refused "is staging's host"
check "... and asks nothing" asked_nothing

pworld
api 5 green
image 5
staging_runs 5 60
promote "${C[5]}"
RC=$?
check "promote refuses a commit not on main (git's history)" refused "is not on main"

pworld
api 3 red
image 3
staging_runs 3 60
promote "${C[3]}"
RC=$?
check "promote: refuses a commit whose full tier is not green" refused "not green"

pworld
: >"$FX/signed"
promote "${C[2]}"
RC=$?
check "promote refuses an image with no signature" refused ".* is not signed"

pworld
staging_runs 1 600
promote "${C[2]}"
RC=$?
check "promote: refuses a commit staging does not run" refused "staging runs ${C[1]}"

pworld
staging_runs 2 10
promote "${C[2]}"
RC=$?
check "promote: refuses a commit staging has run for under 30 minutes" refused "under 30"

pworld
echo 503 >"$(fxurl https://staging.test/healthz).code"
promote "${C[2]}"
RC=$?
check "promote: refuses while staging's lem-control is unhealthy" refused "healthz answered 503"

pworld
echo warning >"$(fxurl https://staging.test/healthz)"
echo 503 >"$(fxurl https://staging.test/healthz).code"
promote "${C[2]}"
check "promote: staging's host warning (503 \"warning\") does not stop it" bash -c '[ "$1" = 0 ] && [ "$2" = c2 ]' _ "$?" "$(version)"

# Production runs commit 3: commit 2 is older.
pworld
on 3
promote "${C[2]}"
RC=$?
check "promote refuses a commit older than production's (git's history)" \
  bash -c '[ "$1" != 0 ] && grep -q "is not a later commit than $2" "$3" && [ "$(sed -n "s/^LEM_CONTROL_IMAGE=//p" "$4")" = "$5" ]' \
  _ "$RC" "${C[3]}" "$T/out" "$T/etc/lem.env" "$IMG@${D[3]}"
promote --allow-rollback "${C[2]}"
check "promote --allow-rollback: takes it (same migrations)" bash -c '[ "$1" = 0 ] && [ "$2" = c2 ]' _ "$?" "$(version)"

pworld
promote --dry-run "${C[2]}"
check "promote --dry-run: exits 0, prints the steps" bash -c '[ "$1" = 0 ] && grep -q "^would: back up the database: lem-backup" "$2"' _ "$?" "$T/out"
check "promote --dry-run: changes nothing" unchanged
check "promote --dry-run: keeps nothing" test -z "$(ls -A "$T/keep")"

pworld
for o in 1 2 3; do # three older sets, a day apart
  for f in "$T/keep/lem-control-pre-old$o.tar" "$T/keep/lem-bundle-pre-old$o.tar" "$T/etc/lem.env.pre-old$o"; do
    : >"$f" && touch -d "2026-01-0$o 00:00" "$f"
  done
done
promote "${C[2]}"
check "promote: a tested commit is deployed" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [ "$4" = c2 ]' _ "$?" "$(env_image)" "$IMG@${D[2]}" "$(version)"
check "promote: backed up first, to keep/lem-control-pre-<commit7>.tar" \
  bash -c 'grep -m1 "^lem-" "$1" | grep -qx "lem-backup $2/lem-control-pre-${3:0:7}.tar"' _ "$FX/calls" "$T/keep" "${C[2]}"
check "promote: lem.env and the bundle kept under the commit's name" \
  bash -c 'grep -q "LEM_CONTROL_IMAGE=.*$4" "$1.pre-${3:0:7}" && tar -tf "$2/lem-bundle-pre-${3:0:7}.tar" ./VERSION >/dev/null' _ "$T/etc/lem.env" "$T/keep" "${C[2]}" "${D[1]}"
check "promote: the newest three sets kept, the oldest removed" \
  bash -c '[ "$(ls "$1"/lem-control-pre-*.tar | wc -l)" = 3 ] && [ ! -e "$1/lem-control-pre-old1.tar" ] && [ ! -e "$2.pre-old1" ] && [ -e "$1/lem-bundle-pre-old3.tar" ]' _ "$T/keep" "$T/etc/lem.env"
check "promote: no record or kept files left in its state" test ! -e "$T/promote/pre-current"

pworld
staging_runs 1 600
echo 1 >"$FX/restarts.${D[2]}"
promote --force-untested "${C[2]}"
check "promote --force-untested: staging not asked, unhealthy and no migration: reverted (exit 1)" \
  bash -c '[ "$1" != 0 ] && [ "$2" = "$3" ] && [ "$4" = c1 ] && ! grep -q "^https://staging.test/$" "$5"' _ "$?" "$(env_image)" "$IMG@${D[1]}" "$(version)" "$FX/curl.log"

pworld
LEM_TEST_FULL=switching promote "${C[2]}"
RC=$?
check "promote: the record of the switch cannot be written (full disk): nothing changed" refused "could not write the record"

# A promotion cut short after the image was set; the boot runs it; it
# migrates and is unhealthy. The next lem-promote keeps the files under their
# names first, and never swaps back.
pworld
echo 19 >"$FX/schema.${D[2]}"
echo 1 >"$FX/restarts.${D[2]}"
LEM_TEST_CRASH=env promote "${C[2]}"
"$T/opt/lem/deploy/bin/lem-up"
promote "${C[2]}"
check "promote cut short: the next run keeps lem.env and the bundle under the commit's name" \
  bash -c 'grep -q "LEM_CONTROL_IMAGE=.*$4" "$1.pre-${3:0:7}" && tar -tf "$2/lem-bundle-pre-${3:0:7}.tar" ./VERSION >/dev/null' _ "$T/etc/lem.env" "$T/keep" "${C[2]}" "${D[1]}"
check "promote cut short after a migration: NOT swapped back" never_back
check "promote cut short: says so, and its state is cleared only after the copies" \
  bash -c 'grep -q "LEFT ON its image, DOWN" "$1" && [ ! -e "$2" ]' _ "$T/out" "$T/promote/pre-current"

# ---- 4. cosign's download, and the seams ---------------------------------------
staging_ready
cp "$SBIN/cosign" "$(fxurl https://cosign.test/v9.9.9/cosign-linux-amd64)"
LEM_COSIGN="" pull
check "cosign downloaded, its SHA-256 the pinned one: used, commit 2 deployed" deployed 2
check "cosign downloaded, its SHA-256 the pinned one: installed" test -x "$T/cosign-dir/cosign-v9.9.9"
staging_ready
printf '#!/bin/sh\nexit 0\n' >"$(fxurl https://cosign.test/v9.9.9/cosign-linux-amd64)"
LEM_COSIGN="" pull
RC=$?
check "a downloaded cosign that is not the pinned one is refused, nothing changes" refused "the downloaded cosign"
check "... and nothing of it is kept" test -z "$(ls -A "$T/cosign-dir" 2>/dev/null)"

seams() {
  env -u LEM_TEST LEM_COSIGN=/bin/true LEM_GITHUB_API=https://elsewhere.test LEM_STAGING_MARKER=/tmp/m LEM_TEST_CRASH=env \
    bash -c '. "$1/deploy/bin/lem-common.sh"; . "$1/deploy/bin/lem-deploy.sh"; echo "$LEM_GITHUB_API ${LEM_COSIGN:-unset} $LEM_STAGING_MARKER ${LEM_TEST_CRASH:-unset}"' _ "$T/opt/lem"
}
check "outside the harness, the test seams are ignored" \
  test "$(seams)" = "https://api.github.com unset /etc/lem/staging-instance unset"

echo "staging-test: $fails failed"
[ "$fails" = 0 ]
