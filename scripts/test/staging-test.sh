#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Tests of the staging and promotion scripts, in the harness container. Only
# git is real; docker, curl, cosign and the clock are faked from files in $FX.
# A power cut is LEM_TEST_CRASH, a full disk LEM_TEST_FULL: both are honoured
# only in test mode (lem_test_mode), never on a host.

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

# Put the database first, with more names than fit in a pipe after it.
backup_ok() (
  . "$REPO/deploy/bin/lem-common.sh"
  . "$REPO/deploy/bin/lem-deploy.sh"
  lem_backup_ok "$1"
)
: >"$T/control.db"
: >"$T/another-file-in-the-backup"
awk 'BEGIN { for (i=0; i<50000; i++) print "another-file-in-the-backup" }' |
  tar -C "$T" -cf "$T/long.tar" control.db -T -
check "backup with a long listing after control.db is valid" backup_ok "$T/long.tar"
head -c 768 "$T/long.tar" >"$T/short.tar"
backup_ok "$T/short.tar"
check "backup cut in the next header after control.db is refused" test "$?" != 0

head -c 2048 /dev/zero >"$T/more"
tar -C "$T" -cf "$T/data.tar" control.db more
head -c 1536 "$T/data.tar" >"$T/cut.tar"
backup_ok "$T/cut.tar"
check "backup cut in a later entry at a block boundary is refused" test "$?" != 0
tar -C "$T" -cf "$T/missing.tar" another-file-in-the-backup
backup_ok "$T/missing.tar"
check "backup without control.db is refused" test "$?" != 0

# docker: the registry, local images, labels, schemas and lem-control's
# container, each from a file in $FX.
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
          *engine-release-file*)
            [ ! -e "$FX/inspect-fails" ] && grep -qxF "${d##*@}" "$FX/local" || exit 1
            cat "$FX/takes.${d##*@}" 2>/dev/null || echo ;;
          *'.Id'*) grep -qxF "${d##*@}" "$FX/local" && echo "id-${d##*@}" || exit 1 ;;
          *) cat "$FX/rev.${d##*@}" 2>/dev/null ;;
        esac ;;
      ls) sed 's/^/id-/' "$FX/local" ;;
      rm) id="${!#}"; grep -vxF "${id#id-}" "$FX/local" >"$FX/local.x"; mv "$FX/local.x" "$FX/local"; echo "rm $id" >>"$FX/removed" ;;
    esac ;;
  run)
    # lem-control verify-release: a signature here is the word "signed".
    if [ "${*: -2:1}" = verify-release ]; then
      echo "parent $(tr '\0' ' ' </proc/$PPID/cmdline)" >>"$FX/docker.log"
      [ ! -e "$FX/during" ] || . "$FX/during"
      dir="$(sed -n 's/.* --volume \([^:]*\):.*/\1/p' <<<"$*")"
      # The container's user is not root.
      [ "$(stat -c %a "$dir" "$dir"/lem-release.txt{,.minisig} | paste -sd' ')" = "755 644 644" ] || { echo "release: permission denied" >&2; exit 1; }
      [ "$(cat "$dir/lem-release.txt.minisig")" = signed ] || { echo "release: signed by no pinned key" >&2; exit 1; }
      sed -n 's/^version //p; s/^commit //p' "$dir/lem-release.txt" | paste -sd' '
      exit
    fi
    a=("$@"); d="${a[$#-2]}"; cat "$FX/schema.${d##*@}" 2>/dev/null || exit 125 ;;
  compose)
    case " $* " in
      *" exec "*) [ ! -e "$FX/appdown.$(running)" ] || exit 1 ;;
      *" ps "*) [ -e "$FX/stopped" ] || echo cid ;;
    esac ;;
  inspect)
    img="$(cat "$FX/running")"
    case "$*" in *"{{.Config.Image}} cid") echo "$img"; exit ;; esac
    echo "true $(cat "$FX/restarts.${img##*@}" 2>/dev/null || echo 0) $img $(cat "$FX/start" 2>/dev/null || echo 2026-12-09T00:00:00Z)" ;;
  logs)
    [ ! -e "$FX/log-error" ] || exit 1
    [ ! -e "$FX/rotated.$(running)" ] || exit 0
    echo '{"level":"INFO","msg":"lem-control: listening","addr":"0.0.0.0:8082"}'
    # More than a pipe holds: a reader that leaves at the first match breaks this writer.
    head -c 200000 /dev/zero | tr '\0' '\n' || exit ;;
esac
exit 0
EOF
# curl: each URL's answer is $FX/http/<URL, non-alphanumerics as _> (.code,
# .etag, .headers beside it); a matching If-None-Match gets 304.
cat >"$SBIN/curl" <<'EOF'
#!/usr/bin/env bash
out="" hdr="" w="" head=0 url="" inm="" fail=0 max="" limit=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -D) hdr="$2"; shift ;;
    -w) w="$2"; shift ;;
    -I) head=1 ;;
    --max-filesize) max="$2"; shift ;;
    -H) case "$2" in If-None-Match:*) inm="${2#If-None-Match: }" ;; esac; shift ;;
    --max-time) limit="$2"; shift ;;
    -A | --resolve | --retry) shift ;;
    -*) [[ "$1" =~ ^-[a-zA-Z]*f ]] && fail=1 ;;
    *) url="$1" ;;
  esac
  shift
done
echo "$url${inm:+ [If-None-Match]}" >>"$FX/curl.log"
[ -n "$limit" ] || echo "$url" >>"$FX/unlimited"
LC_ALL=C
f="$FX/http/${url//[^A-Za-z0-9]/_}"
code=404
[ -f "$f" ] && code=200
[ -f "$f.code" ] && code="$(<"$f.code")"
[ -z "$max" ] || [ ! -f "$f" ] || [ "$(stat -c %s "$f")" -le "$max" ] || exit 63
headers="x-ratelimit-remaining: 50"
[ -f "$f.etag" ] && headers="$headers"$'\n'"etag: $(<"$f.etag")"
[ -f "$f.headers" ] && headers="$headers"$'\n'"$(<"$f.headers")"
[ -n "$inm" ] && [ -f "$f.etag" ] && [ "$inm" = "$(<"$f.etag")" ] && [ "$code" = 200 ] && code=304
if [ -n "$hdr" ]; then
  h="$(printf 'HTTP/1.1 %s\r\n%s\r\n\r\n.' "$code" "$headers")"
  h="${h%.}"
  printf '%s' "${h//$'\n'/$'\r\n'}" >"$hdr"
fi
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

# The fixture: four commits of main and one off it, each a whole bundle with
# lem-up and lem-backup faked and the fake cosign pinned in pins.env.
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

# Nearly every check below makes a world and its answers: what runs for each
# job or run of one is the shell's own, and one jq writes a whole list.
fxurl() { local LC_ALL=C; echo "$FX/http/${1//[^A-Za-z0-9]/_}"; }
RUNS_URL="https://api.test/repos/lem-app/lem/actions/runs?branch=main&per_page=100"
checks_url() { echo "https://api.test/repos/lem-app/lem/commits/$1/check-runs?per_page=100&filter=all"; }
jobs_url() { echo "https://api.test/repos/lem-app/lem/actions/runs/$1/jobs?filter=all&per_page=100"; }
# run_of N WORKFLOW: the id of commit N's run of it.
run_of() { awk -F'\t' -v w=".github/workflows/$2" -v s="${C[$1]}" '$1 == w && $7 == s {print $2}' "$T/runs.tsv" | tail -1; }
asked_jobs() { # N: requests for the jobs of commit N's runs
  local id n=0
  for id in $(awk -F'\t' -v s="${C[$1]}" '$7 == s {print $2}' "$T/runs.tsv"); do
    n=$((n + $(grep -cF "/actions/runs/$id/jobs" "$FX/curl.log")))
  done
  echo "$n"
}

# world STAGING: a fresh instance on commit 1 (image D1, schema 18, healthy);
# nothing in the API yet.
world() {
  rm -rf "$FX" "$T/opt" "$T/etc" "$T/state" "$T/promote" "$T/keep" "$T/runs.tsv" "$T/cosign-dir"
  mkdir -p "$FX/http" "$T/opt/lem" "$T/etc/control" "$T/keep"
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
export LEM_ETC="$T/etc" LEM_ENV="$T/etc/lem.env" LEM_STAGING_STATE="$T/state" LEM_PROMOTE_STATE="$T/promote" LEM_PROMOTE_KEEP="$T/keep"

# shards_of WORKFLOW: the jobs its run holds beside the ones lem-green names.
shards_of() {
  case "$1" in
    go.yml) printf '%s\n' go 'go (harness tests)' 'go -race (engine, installer)' ;;
    e2e.yml) printf '%s\n' 'e2e (chromium:1/6)' 'e2e (cut)' 'e2e full size (chromium)' ;;
    runtime-e2e.yml) printf '%s\n' 'runtime-e2e (webkit 1/6)' 'runtime-e2e (firefox 1/4)' ;;
    bundle.yml) printf '%s\n' 'bundle (part 1)' 'bundle (part 2)' ;;
  esac
}
# api N STATE: commit N's runs and each run's jobs. STATE: green; red (go.yml
# failed); pending (e2e.yml running); cancelled (e2e.yml's run cancelled by a
# newer push, every job of it cancelled); jobred (a job of go.yml failed); nopub;
# old (e2e.yml's run as main made it before its reuse: every lane, no reuse
# job, no full-size job); old-cancelled (... that run cancelled); full (one run
# of full.yml and none of the others); fullred (... that ended red); fulljob (...
# green, but for one job).
api() {
  local n="$1" st="$2" sha="${C[$1]}" wf suite jobs status concl c j checks="$T/checks.tsv"
  local created="2026-12-09T0$n:00:00Z"
  : >"$checks"
  # A commit's runs are replaced whole: its world is this state alone.
  [ ! -f "$T/runs.tsv" ] || { awk -F'\t' -v s="$sha" '$7 != s' "$T/runs.tsv" >"$T/runs.x" && mv "$T/runs.x" "$T/runs.tsv"; }
  while IFS='|' read -r wf suite jobs; do
    SUITE=$((SUITE + 1)) status=completed concl=success
    [ "$st" = red ] && [ "$wf" = go.yml ] && concl=failure
    [ "$st" = pending ] && [ "$wf" = e2e.yml ] && status=in_progress concl=""
    [ "$st" = cancelled ] || [ "$st" = old-cancelled ] && [ "$wf" = e2e.yml ] && concl=cancelled
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t1\n' ".github/workflows/$wf" "$SUITE" "$status" "$concl" "$created" push "$sha" >>"$T/runs.tsv"
    IFS=';' read -ra js <<<"$jobs"
    mapfile -t -O "${#js[@]}" js < <(shards_of "$wf" | { case "$st" in old*) grep -v '^e2e full size ' ;; *) cat ;; esac; })
    for j in "${js[@]}"; do
      c=success
      [ "$st" = jobred ] && [ "$j" = "go -race (engine, installer)" ] && c=failure
      [ "$st" = cancelled ] || [ "$st" = old-cancelled ] && [ "$wf" = e2e.yml ] && c=cancelled
      CHECK=$((CHECK + 1))
      printf '%s\t%s\t%s\t%s\n' "$SUITE" "$j" "$c" "$CHECK" >>"$checks"
    done
    # A reusable workflow's run on a push starts with its reuse job.
    if [ "$suite" != - ] && ! { [ "$wf" = e2e.yml ] && [[ "$st" == old* ]]; }; then
      CHECK=$((CHECK + 1))
      printf '%s\treuse / tested on its pull request? (%s)\tsuccess\t%s\n' "$SUITE" "$suite" "$CHECK" >>"$checks"
    fi
  done < <([[ "$st" == full* ]] || lem_green_want)
  if [[ "$st" == full* ]]; then
    SUITE=$((SUITE + 1))
    printf '%s\t%s\tcompleted\t%s\t%s\tpush\t%s\t1\tmain\n' .github/workflows/full.yml "$SUITE" "$([ "$st" = fullred ] && echo failure || echo success)" "$created" "$sha" >>"$T/runs.tsv"
    while IFS= read -r j; do
      CHECK=$((CHECK + 1))
      printf '%s\t%s\t%s\t%s\n' "$SUITE" "$j" "$([ "$st$j" = "fulljobgo / go" ] && echo failure || echo success)" "$CHECK" >>"$checks"
    done < <(bash "$REPO/scripts/ci-full-green.sh" --full-want)
  fi
  if [ "$st" != nopub ]; then
    SUITE=$((SUITE + 1))
    printf '%s\t%s\tcompleted\t%s\t%s\tpush\t%s\t1\n' .github/workflows/publish-main.yml "$SUITE" "$([ "${PUB:-}" = red ] && echo failure || echo success)" "$created" "$sha" >>"$T/runs.tsv"
    # QUEUE: the merge queue's proof in publish-main.yml's run. proven: its
    # job "staging may deploy" green; skipped: not proven; forged: green, but
    # in a check suite that is no run of main; none (unset): no such job.
    case "${QUEUE:-}" in
      proven | skipped)
        CHECK=$((CHECK + 1))
        printf '%s\tstaging may deploy\t%s\t%s\n' "$SUITE" "$([ "$QUEUE" = proven ] && echo success || echo skipped)" "$CHECK" >>"$checks"
        ;;
      forged)
        # A check run made through the API, in publish-main.yml's own
        # check suite: on the commit's check runs, never in the run's jobs.
        CHECK=$((CHECK + 1))
        printf '%s\tstaging may deploy\tsuccess\t%s\n' "$SUITE" "$CHECK" >"$T/forged.tsv"
        checks_json "$T/forged.tsv" >"$(fxurl "$(checks_url "$sha")")"
        ;;
    esac
  fi
  cp "$checks" "$T/jobs.$sha.tsv"
  while IFS=$'\t' read -r j c; do echo "$c" >"$(fxurl "$(jobs_url "$j")")"; done < <(jobs_json <"$checks")
  # A run that has no jobs yet answers an empty list.
  for j in $(awk -F'\t' -v s="$sha" '$7 == s {print $2}' "$T/runs.tsv"); do
    [ -f "$(fxurl "$(jobs_url "$j")")" ] || echo '{"jobs":[]}' >"$(fxurl "$(jobs_url "$j")")"
  done
  runs_json "$T/runs.tsv" >"$(fxurl "$RUNS_URL")"
  echo '"etag-runs"' >"$(fxurl "$RUNS_URL").etag"
  grep -F "$sha" "$T/runs.tsv" | runs_json - >"$(fxurl "https://api.test/repos/lem-app/lem/actions/runs?head_sha=$sha&per_page=100")"
}
jobs_json() { # each run's id, and the answer to a request for its jobs
  jq -R -s -r '[split("\n")[] | select(. != "") | split("\t")] | group_by(.[0])[]
    | .[0][0] + "\t" + ({jobs: map({name: .[1], conclusion: (if .[2] == "" then null else .[2] end), id: (.[3] | tonumber)})} | tojson)'
}
checks_json() {
  jq -R -s '{check_runs: [split("\n")[] | select(. != "") | split("\t")
    | {check_suite: {id: (.[0] | tonumber)}, name: .[1], conclusion: (if .[2] == "" then null else .[2] end), id: (.[3] | tonumber)}]}' "$1"
}
runs_json() {
  jq -R -s '{workflow_runs: [split("\n")[] | select(. != "") | split("\t")
    | {path: .[0], id: (.[1] | tonumber), status: .[2], conclusion: (if .[3] == "" then null else .[3] end),
       created_at: .[4], event: .[5], head_sha: .[6], run_attempt: (.[7] | tonumber), head_branch: (.[8] // "main")}]}' "$1"
}
# image N [DIGEST]: commit N's image published as DIGEST, labelled and signed.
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

world on
api 2 green
api 3 red
api 4 pending
lg() { (LEM_GREEN_JOBS="$T/jobs.tsv" && lem_green_judge "$1" "$T/runs.tsv" lem_green_jobs_file 2>/dev/null); }
cp "$T/jobs.${C[2]}.tsv" "$T/jobs.tsv"
check "green rule: every workflow and job green is green" lg "${C[2]}"
check "green rule: a failed workflow is not green" fails_with lg "${C[3]}"
check "green rule: a workflow still running is not green" fails_with lg "${C[4]}"
check "green rule: a commit with no runs is not green" fails_with lg "${C[1]}"
# A suite main's run skipped (reuse.yml) counts only on all three clauses.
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
skip "$GO" go "go (harness tests)" "go -race (engine, installer)"
check "reused suite: go.yml skipped on main's first attempt, every other attempt green, is green" lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$E2E" "e2e (chromium:1/6)" "e2e (cut)"
check "reused suite: e2e.yml's lanes skipped on main's first attempt, its full size and verdict green, is green" lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$DASH" dashboard
check "reused suite: dashboard.yml skipped (suite -) is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$GO" go "go (harness tests)" "go -race (engine, installer)"
awk -F'\t' -v OFS='\t' -v k="$GO" '$2 == k {$8 = 2} {print}' "$T/runs.tsv" >"$T/runs.a2"
check "reused suite: skipped in run attempt 2 is not green" fails_with lgx "$T/jobs.skip" "$T/runs.a2"
awk -F'\t' -v OFS='\t' -v k="$GO" '$2 == k {$8 = "-"} {print}' "$T/runs.tsv" >"$T/runs.a0"
check "reused suite: skipped in a run of unknown attempt is not green" fails_with lgx "$T/jobs.skip" "$T/runs.a0"
skip "$GO" "go (harness tests)" "go -race (engine, installer)"
printf '%s\tgo\tfailure\t4000\n' "$GO" >>"$T/jobs.skip"
check "reused suite: skipped beside a job with an attempt that failed (its latest green) is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$GO" "go (harness tests)"
awk -F'\t' -v OFS='\t' -v k="$GO" '$1 == k && $2 == "go -race (engine, installer)" {$3 = "cancelled"} {print}' "$T/jobs.skip" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.skip"
check "reused suite: skipped beside a cancelled job is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
skip "$GO" "go (harness tests)"
awk -F'\t' -v OFS='\t' -v k="$GO" '$1 == k && $2 == "go (harness tests)" {$3 = "neutral"} {print}' "$T/jobs.skip" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.skip"
check "reused suite: a job of an unknown conclusion is not green" fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
# GitHub never expands a matrix skipped whole: it lists one job under the
# unexpanded name.
# mskip KEY NAME CONCLUSION: that run's jobs, its reuse job and verdict
# replaced by that one job.
RT="$(key_of runtime-e2e.yml)"
RT_TPL='runtime-e2e (${{ matrix.part }})'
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
check "reused suite: e2e.yml's unexpanded matrix job concluding success is not green" \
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
printf '%s\truntime-e2e (webkit 1/6)\tfailure\t4999\n' "$RT" >>"$T/jobs.skip"
check "reused suite: a matrix skipped whole beside an attempt of one of its jobs that failed is not green" \
  fails_with lgx "$T/jobs.skip" "$T/runs.tsv"
# Each suite is read by its verdict; a run from before the verdicts is not green.
# verdict KEY CONCLUSION (- drops it) [SHARDS' CONCLUSION]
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
for f in runtime-e2e e2e go bundle installer macos-installer; do
  for r in skipped cancelled; do
    verdict "$(key_of "$f.yml")" "$r"
    check "verdicts: $f.yml's verdict $r (a cancelled run), every shard green, is not green" \
      eval '! cmp -s "$T/jobs.tsv" "$T/jobs.v" && fails_with lgx "$T/jobs.v" "$T/runs.tsv"'
  done
done
verdict "$GO" failure
check "verdicts: go.yml's verdict failed, every shard green, is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" cancelled
check "verdicts: go.yml's verdict cancelled is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" -
awk -F'\t' -v OFS='\t' -v k="$GO" '$1 == k && $2 == "go (harness tests)" {$3 = "failure"} {print}' "$T/jobs.v" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.v"
check "verdicts: a shard of go.yml failed and no verdict (a run from before them) is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$GO" success
awk -F'\t' -v OFS='\t' -v k="$GO" '$1 == k && $2 == "go (harness tests)" {$3 = "failure"} {print}' "$T/jobs.v" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.v"
check "verdicts: a shard of go.yml failed beside its verdict green is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
verdict "$E2E" failure
check "verdicts: e2e.yml's verdict failed (its full sizes red), every lane green, is not green" fails_with lgx "$T/jobs.v" "$T/runs.tsv"
# A schedule or manual run skips the reuse caller job: GitHub records it as
# one job named `reuse`, which is not a suite job skipped.
sched() {
  awk -F'\t' -v OFS='\t' -v k="$GO" -v j="${1:-}" -v c="${2:-}" '
    $1 == k && $2 ~ /^reuse \/ / {$2 = "reuse"; $3 = "skipped"}
    $1 == k && j != "" && $2 == j {$3 = c}
    {print}' "$T/jobs.tsv" >"$T/jobs.s"
  awk -F'\t' -v OFS='\t' -v k="$GO" '$2 == k {$6 = "schedule"} {print}' "$T/runs.tsv" >"$T/runs.s"
}
sched
check "schedule: go.yml's run with \`reuse\` skipped, every shard and its verdict green, is green" lgx "$T/jobs.s" "$T/runs.s"
sched "go (harness tests)" skipped
check "schedule: ... with a shard skipped is not green" fails_with lgx "$T/jobs.s" "$T/runs.s"
sched "go verdict" skipped
check "schedule: ... with its verdict skipped is not green" fails_with lgx "$T/jobs.s" "$T/runs.s"
cp "$T/jobs.tsv" "$T/jobs.rerun"
printf '%s\tgo (harness tests)\tfailure\t3999\n' "$GO" >>"$T/jobs.rerun"
check "green rule: a job whose older attempt failed and newest (highest id) passed is green" lgx "$T/jobs.rerun" "$T/runs.tsv"
printf '%s\tgo -race (engine, installer)\tfailure\t9999\n' "$GO" >>"$T/jobs.rerun"
check "green rule: a job whose newest attempt failed is not green" fails_with lgx "$T/jobs.rerun" "$T/runs.tsv"
grep -v $'\tgo verdict\t' "$T/jobs.tsv" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.tsv"
check "green rule: a run green without its verdict is not green" fails_with lg "${C[2]}"
sed -i 's/\tpush\t/\tpull_request\t/' "$T/runs.tsv"
check "green rule: a pull request's runs never count" fails_with lg "${C[2]}"

# Both staging marks are needed: lem.env's own line and the marker.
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

# e2e.yml's run on main is cancelled by a newer push's: the older commit is
# never green, and never holds back the newer one.
world on
api 2 cancelled
api 3 green
image 2
image 3
check "e2e cancelled: the commit is not green" fails_with lg "${C[2]}"
pull
check "e2e cancelled on the older commit: exits 0" test "$?" = 0
check "e2e cancelled on the older commit: the newer green commit 3 deployed" deployed 3
world on
api 2 cancelled
api 3 pending
image 2
image 3
pull
check "e2e cancelled on the older commit, the newer one's still running: exits 0" test "$?" = 0
check "... the cancelled commit is not deployed: staging waits for the newer one" unchanged
world on
api 2 green
api 3 cancelled
image 2
image 3
pull
check "e2e cancelled on the newest commit (a re-run of it, say, cancelled by hand): the older green commit 2 deployed, never 3" deployed 2

# One run of full.yml stands for them all.
world on
api 2 full
api 3 fulljob
api 4 fullred
image 2
image 3
image 4
# A run judges two commits at most: the second comes to commit 2.
pull
pull
check "full.yml: the green run's commit 2 deployed, not 3 with a red job nor 4 with a red run" deployed 2
check "full.yml: a red run is refused by the runs alone, its jobs not asked" test "$(asked_jobs 4)" = 1
world on
api 2 fullred
image 2
pull
check "full.yml: red on the commit: not deployed" unchanged

# The record of the builds staging ran: a line a run, the newest last.
world on
api 2 green
image 2
pull
run_line() { sed -n "$1p" "$T/state/runs"; }
check "record: commit 1, running when the run began, ended at the switch" \
  test "$(run_line 1)" = "${C[1]} ${D[1]} $NOW $NOW ended"
read -r rc_ rd_ S rl_ rr_ <<<"$(run_line 2)"
check "record: commit 2's run begins once it is deployed healthy" \
  test "$rc_ $rd_ $rl_ $rr_" = "${C[2]} ${D[2]} $S running"
check "record: lem-control's copy is the record, readable by it" \
  bash -c 'cmp -s "$1" "$2" && [ "$(stat -c %a "$2")" = 644 ]' _ "$T/state/runs" "$T/etc/control/staging-runs"
echo $((S + 300)) >"$LEM_TEST_CLOCK"
pull
check "record: a check that passed moves the run's last check" test "$(run_line 2)" = "${C[2]} ${D[2]} $S $((S + 300)) running"
touch "$T/state/paused"
echo $((S + 600)) >"$LEM_TEST_CLOCK"
pull
rm -f "$T/state/paused"
check "record: paused, still checked" test "$(run_line 2)" = "${C[2]} ${D[2]} $S $((S + 600)) running"
check "record: the copy follows" cmp -s "$T/state/runs" "$T/etc/control/staging-runs"
echo $((S + 1300)) >"$LEM_TEST_CLOCK"
pull
check "record: no check for over 10 minutes ends the run, and a new one begins" \
  bash -c '[ "$1" = "$3 $4 $5 $6 ended" ] && [ "$2" = "$3 $4 $7 $7 running" ]' _ "$(run_line 2)" "$(run_line 3)" \
  "${C[2]}" "${D[2]}" "$S" "$((S + 600))" "$((S + 1300))"
echo 1 >"$FX/restarts.${D[2]}"
echo $((S + 1600)) >"$LEM_TEST_CLOCK"
pull
check "record: a check that failed ends the run as failed, its last check the one that passed" \
  test "$(run_line 3)" = "${C[2]} ${D[2]} $((S + 1300)) $((S + 1300)) failed"
check "... and begins none" test "$(wc -l <"$T/state/runs")" = 3

staging_ready
echo 1 >"$FX/restarts.${D[2]}"
pull
check "record: a deploy that was unhealthy is a failed run of its commit" \
  bash -c 'grep -q "^$1 $2 [0-9]* [0-9]* failed$" "$3"' _ "${C[2]}" "${D[2]}" "$T/state/runs"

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
check "no green commit: the commit green but for one job was judged by its runs' jobs" grep -qF "/actions/runs/$(run_of 3 go.yml)/jobs" "$FX/curl.log"
check "no green commit: a commit with no image published is not a candidate" bash -c '! grep -qF "main-$1" "$2"' _ "${C[4]}" "$FX/curl.log"

staging_ready
GOJ="$(jobs_url "$(run_of 2 go.yml)")"
p1="$(fxurl "$GOJ")"
jq '{jobs: [.jobs[] | select(.name == "go verdict")]}' "$p1" >"$(fxurl "$GOJ&page=2")"
jq '{jobs: [.jobs[] | select(.name != "go verdict")]}' "$p1" >"$p1.x" && mv "$p1.x" "$p1"
echo "link: <$GOJ&page=2>; rel=\"next\"" >"$p1.headers"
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

# Observe a start while the log still has its first line, then rotate it.
world on
api 1 green
pull
touch "$FX/rotated.${D[1]}"
api 2 green
echo '"etag-new"' >"$(fxurl "$RUNS_URL").etag"
image 2
echo 2026-12-10T00:00:00Z >"$FX/start"
pull
RC=$?
check "rotated logs: a later start needs its own listening line" refused "has not logged that it listens"
rm "$FX/start"
touch "$FX/log-error"
pull
RC=$?
check "rotated logs: a Docker log error still blocks deployment" refused "not healthy before the switch"
rm "$FX/log-error"
touch "$FX/appdown.${D[1]}"
pull
RC=$?
check "rotated logs: a previously observed start must still answer health checks" refused "did not answer 200"
rm "$FX/appdown.${D[1]}"
pull
check "rotated logs: a healthy start already seen listening can deploy" deployed 2

staging_ready
touch "$FX/rotated.${D[2]}"
pull
check "new deployment must log its own listening line" test "$(state status)" = reverted

staging_ready
LEM_TEST_CRASH=env pull
"$T/opt/lem/deploy/bin/lem-up"
touch "$FX/rotated.${D[2]}"
echo "cid $IMG@${D[2]} 2026-12-09T00:00:00Z" >"$T/state/listening"
pull
check "recovery requires the listening line even with a matching record" test "$(state status)" = reverted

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
exec {held}>"$T/state/lock"
check "lock: the first run's is taken" flock -n "$held"
timeout 20 "$T/opt/lem/deploy/bin/lem-staging-pull" >"$T/out" 2>&1
check "lock: a second run waits for nothing, exits 0" test "$?" = 0
check "lock: ... and asks nothing" asked_nothing
check "lock: ... and changes nothing" unchanged
exec {held}>&-

# A full disk while writing the switch's record stops everything before anything changes.
staging_ready
LEM_TEST_FULL=switching pull
RC=$?
check "the record of the switch cannot be written (full disk): refused, nothing changed" refused "could not write the record"
check "... no record, no half record" bash -c '[ ! -e "$1/switching" ] && [ ! -e "$1/switching.part" ]' _ "$T/state/previous"

# A power cut after lem.env names the new image; the boot's lem-up runs it,
# it migrates and is unhealthy: never swapped back.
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

# Staging's other way: the merge queue's run proved every suite
# (publish-main.yml's job "staging may deploy"); main's runs are not awaited.
lq() { (LEM_GREEN_JOBS="$T/jobs.tsv" && lem_green_queue "$1" "$T/runs.tsv" lem_green_jobs_file 2>/dev/null); }
jobs_of() { cp "$T/jobs.${C[$1]}.tsv" "$T/jobs.tsv"; }
world on
QUEUE=proven api 2 red
image 2
pull
check "queue proof: main's go.yml red, the queue proved every suite: deployed" deployed 2
check "... and says how" grep -qF "the merge queue's run of ${C[2]} proved every suite" "$T/out"
world on
QUEUE=proven api 2 pending
image 2
pull
check "queue proof: main's e2e.yml still running: deployed" deployed 2
world on
QUEUE=proven api 2 cancelled
image 2
pull
check "queue proof: main's e2e.yml cancelled by a newer push: deployed" deployed 2
world on
QUEUE=skipped api 2 red
image 2
pull
check "queue proof: not proven (the job skipped), main red: not deployed" unchanged
check "... the queue's answer is kept" bash -c '[[ " $1 " == *" $2 "* ]]' _ "$(state queue_no)" "${C[2]}"
: >"$FX/curl.log"
pull
check "... and not asked again while main is not green: no request for its jobs" test "$(asked_jobs 2)" = 0
check "... still not deployed" unchanged
world on
QUEUE=skipped api 2 green
image 2
pull
check "queue proof: not proven, main's runs all green: deployed by main's rule" deployed 2
world on
api 2 red
image 2
pull
check "queue proof: no such job in publish-main.yml's run (a run from before it), main red: not deployed" unchanged
world on
QUEUE=forged api 2 red
image 2
pull
check "queue proof: a check run of the job's name made in publish-main.yml's own check suite (not one of its jobs): not deployed" unchanged
jobs_of 2
check "... lem-green alone refuses it too" fails_with lq "${C[2]}"
world on
QUEUE=proven PUB=red api 2 red
image 2
pull
check "queue proof: publish-main.yml's run failed, its proof job green: not deployed" unchanged
world on
QUEUE=proven api 2 nopub
image 2
pull
check "queue proof: no run of publish-main.yml on the commit: not deployed" unchanged
world on
QUEUE=proven api 2 red
pull
check "queue proof: proven, no image published: not deployed" unchanged
check "... and says so" grep -qF "no image for ${C[2]}" "$T/out"
world on
QUEUE=proven api 2 red
image 2
: >"$FX/signed"
pull
RC=$?
check "queue proof: proven, the image not signed by publish-main.yml: refused" test "$RC" = 1
check "... and not deployed" untouched
world on
QUEUE=proven api 2 red
api 3 red
QUEUE=proven api 4 red
image 2
image 3
image 4
pull
check "queue proof: the newest proven commit (4) is deployed over an older one" deployed 4
# lem-green alone, on the fixture the api function writes.
world on
QUEUE=proven api 2 red
jobs_of 2
check "lem-green queue: proven" lq "${C[2]}"
check "lem-green judge: the same commit is not green by main's rule" fails_with lg "${C[2]}"

promote() { "$T/opt/lem/deploy/bin/lem-promote" "$@" >"$T/out" 2>&1; }
said() { [ -z "$1" ] || grep -qF -- "$1" "$T/out"; }
staging_runs() { # N MINUTES [HOST]: staging runs commit N's image since MINUTES ago, its record says, and is healthy
  local h="${3:-staging.test}"
  echo "<!doctype html><meta name=\"lem-staging\" content=\"${C[$1]} ${D[$1]} $(date -u -d "@$((NOW - $2 * 60))" +%Y-%m-%dT%H:%M:%SZ)\">" \
    >"$(fxurl "https://$h/")"
  printf '%s %s %s %s running\n' "${C[$1]}" "${D[$1]}" $((NOW - $2 * 60)) "$NOW" >"$(fxurl "https://$h/staging-runs")"
  : >"$(fxurl "https://$h/healthz")"
}
staging_ran() { # N MINUTES RESULT AGO: before what the record holds, a run of commit N's image, MINUTES long, its last check AGO minutes ago
  local f end=$((NOW - $4 * 60))
  f="$(fxurl https://staging.test/staging-runs)"
  { printf '%s %s %s %s %s\n' "${C[$1]}" "${D[$1]}" $((end - $2 * 60)) "$end" "$3"; cat "$f"; } >"$f.x" && mv "$f.x" "$f"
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
check "promote: refuses a commit staging has no run of" refused "shows no run of ${C[2]}"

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
check "promote --dry-run: no startup record written" test ! -e "$T/promote/listening"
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

# A promotion cut short after the image was set; the boot runs it, it
# migrates and is unhealthy. The next lem-promote never swaps back.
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

# An image from before engine_release_file refuses to start on a control.json
# that has it: whatever lem.env names decides, at each point of a promotion.
offer_file() { LEM_BUNDLE="$REPO" "$T/opt/lem/deploy/bin/lem-render" control-json 2>/dev/null | jq -r '.engine_release_file // "none"'; }
pworld
echo yes >"$FX/takes.${D[2]}"
LEM_TEST_CRASH=bundle promote "${C[2]}"
check "promote cut short between the bundle and the image: the older image is given no engine_release_file" \
  test "$(version) $(env_image) $(offer_file)" = "c2 $IMG@${D[1]} none"
pworld
echo yes >"$FX/takes.${D[2]}"
LEM_TEST_CRASH=env promote "${C[2]}"
check "... after the image was set: the image that takes it is given it" \
  test "$(version) $(env_image) $(offer_file)" = "c2 $IMG@${D[2]} /etc/lem-control/engine-release"
sed -i "s|^LEM_CONTROL_IMAGE=.*|LEM_CONTROL_IMAGE=$IMG@${D[1]}|" "$T/etc/lem.env"
check "... the older image set back by hand: not given it" test "$(version) $(offer_file)" = "c2 none"
on 2
sed -i "/${D[2]}/d" "$FX/local"
check "render: an image not here yet is pulled, then asked" test "$(offer_file)" = /etc/lem-control/engine-release
touch "$FX/inspect-fails"
check "render: docker does not say whether the image takes it: refused, and says so" bash -c \
  '! LEM_BUNDLE="$1" "$2" control-json >"$3" 2>&1 && grep -q "whether it takes engine_release_file is not known" "$3" && ! grep -q "{" "$3"' \
  _ "$REPO" "$T/opt/lem/deploy/bin/lem-render" "$T/out"

# Staging has moved on: its record keeps the runs before.
mworld() { # production on commit 1; commits 2 to 4 green and signed; staging on commit 4 for 10 minutes
  world off
  for n in 2 3 4; do api "$n" green; image "$n"; done
  staging_runs 4 10
}
mworld
staging_ran 2 45 ended 20
promote "${C[2]}"
check "promote: soaked 45 minutes, then replaced: deployed" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ]' _ "$?" "$(env_image)" "$IMG@${D[2]}"
check "... and says staging moved on" said "staging ran ${C[2]} (${D[2]}) for 45 minutes, healthy, before it moved on"

mworld
staging_ran 2 10 ended 20
promote "${C[2]}"
RC=$?
check "promote: replaced after 10 minutes, before its soak: refused" refused "staging ran ${C[2]} healthy for 10 minutes at most, under 30"

mworld
staging_ran 2 20 ended 20
staging_ran 2 20 ended 45
promote "${C[2]}"
RC=$?
check "promote: two runs of 20 minutes are not one of 30: refused" refused "for 20 minutes at most, under 30"

mworld
staging_ran 2 45 failed 20
promote "${C[2]}"
RC=$?
check "promote: a run that failed a check: refused" refused "shows a run of ${C[2]} that failed"

pworld
staging_ran 2 5 failed 60
promote "${C[2]}"
RC=$?
check "promote: still on staging for 45 minutes, but an earlier run of it failed: refused" refused "shows a run of ${C[2]} that failed"

mworld
staging_ran 2 45 ended 20
sed -i "s/^\(${C[2]}\) sha256:[0-9a-f]*/\1 ${D[3]}/" "$(fxurl https://staging.test/staging-runs)"
promote "${C[2]}"
RC=$?
check "promote: staging ran the commit as another image: refused" refused "staging ran ${C[2]} as ${D[3]}, not ${D[2]}"

mworld
echo "${C[2]} ${D[2]} 1 2 fine" >>"$(fxurl https://staging.test/staging-runs)"
promote "${C[2]}"
RC=$?
check "promote: a record with a line it cannot read: refused" refused "is not readable at line 2"

# A NUL byte would put grep in binary mode, where it prints nothing: the line must still refuse.
mworld
printf '%s %s 1 2 failed\0\n' "${C[2]}" "${D[2]}" >>"$(fxurl https://staging.test/staging-runs)"
promote "${C[2]}"
RC=$?
check "promote: a record with a NUL byte in a line: refused" refused "is not readable at line 2"

mworld
rm -f "$(fxurl https://staging.test/staging-runs)"
promote "${C[2]}"
RC=$?
check "promote: staging serves no record: refused" refused "served no record"

# Older than production: refused, whatever staging's record says.
mworld
on 3
staging_ran 2 45 ended 20
promote "${C[2]}"
RC=$?
check "promote: soaked, but older than production's commit: refused" \
  bash -c '[ "$1" != 0 ] && grep -q "is not a later commit than $2" "$3" && [ "$(sed -n "s/^LEM_CONTROL_IMAGE=//p" "$4")" = "$5" ]' \
  _ "$RC" "${C[3]}" "$T/out" "$T/etc/lem.env" "$IMG@${D[3]}"
promote --newest
check "promote --newest: production on 3, only commit 2 soaked: nothing done (exit 0)" \
  bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && ! grep -q "^lem-up" "$4" && grep -q "nothing done" "$5"' \
  _ "$?" "$(env_image)" "$IMG@${D[3]}" "$FX/calls" "$T/out"

# --newest: commit 4 runs 10 minutes (under 30), 3 and 2 soaked before it.
mworld
staging_ran 3 40 ended 10
staging_ran 2 40 ended 50
promote --newest
check "promote --newest: the latest soaked commit (3), not the one still soaking (4) or an earlier one (2)" \
  bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [ "$4" = c3 ]' _ "$?" "$(env_image)" "$IMG@${D[3]}" "$(version)"
check "... and says why not 4" said "not ${C[4]}: staging ran ${C[4]} healthy for 10 minutes at most, under 30"
promote --newest
check "promote --newest: production now runs it: nothing done (exit 0)" \
  bash -c '[ "$1" = 0 ] && [ "$(grep -c "^lem-up" "$2")" = 1 ] && grep -q "production runs $3, and nothing later" "$4"' \
  _ "$?" "$FX/calls" "${C[3]}" "$T/out"

world off
api 2 green
api 3 red
api 4 green
for n in 2 3 4; do image "$n"; done
staging_runs 4 10
staging_ran 3 40 ended 10
staging_ran 2 40 ended 50
promote --newest
check "promote --newest: the latest soaked commit not green: the one before it (2)" \
  bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ]' _ "$?" "$(env_image)" "$IMG@${D[2]}"

mworld
staging_ran 3 40 failed 10
staging_ran 2 40 ended 50
promote --newest --dry-run
check "promote --newest --dry-run: a failed run passed over, commit 2 named, nothing changed" \
  bash -c '[ "$1" = 0 ] && grep -q "the latest commit of main that passed staging: $2" "$3"' _ "$?" "${C[2]}" "$T/out"
check "... nothing changed" unchanged

mworld
promote --newest --force-untested
RC=$?
check "promote --newest refuses --force-untested" refused "not with --force-untested"
promote --newest "${C[2]}"
RC=$?
check "promote --newest refuses a commit beside it" refused "usage:"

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

# The soak follows what changed since production's commit. Three more commits
# of main: 6 changes web assets only, 7 a Go file, 8 the migrations.
commit_files() { # N FILE...: commit N of main writes each FILE
  local n="$1" f
  shift
  for f in "$@"; do mkdir -p "$(dirname "$SRC/$f")" && echo "c$n" >"$SRC/$f"; done
  git -C "$SRC" add -A
  git -C "$SRC" commit -q -m "c$n"
  C[n]="$(git -C "$SRC" rev-parse HEAD)" D[n]="sha256:$(printf '%064d' "$n")"
}
commit_files 6 web/dashboard/src/app.tsx internal/control/web/term.js docs/operations/staging.md
commit_files 7 internal/cp/serve/serve.go
commit_files 8 internal/cp/store/migrations.go
sworld() { # PROD N MINUTES: production on commit PROD; commit N green, signed, run by staging for MINUTES
  world off
  PROD="$1"
  on "$1"
  api "$2" green
  image "$2"
  staging_runs "$2" "$3"
}
held() { # refused, production left on its commit and nothing started
  [ "$RC" != 0 ] && said "$1" && [ "$(env_image)" = "$IMG@${D[$PROD]}" ] && ! grep -q '^lem-up' "$FX/calls"
}

sworld 4 6 10
promote "${C[6]}"
check "promote: web assets only, staging ran it 10 minutes: deployed" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ]' _ "$?" "$(env_image)" "$IMG@${D[6]}"
check "... and says it chose 5 minutes, and why" said "soak: 5 minutes: only web assets changed since ${C[4]} (3 files"

sworld 4 6 3
promote "${C[6]}"
RC=$?
check "promote: web assets only, staging ran it 3 minutes: refused" held "under 5"

sworld 6 7 10
promote "${C[7]}"
RC=$?
check "promote: a Go file changed keeps 30 minutes" held "under 30"
check "... and names the file" said "soak: 30 minutes: a file outside the web assets changed since ${C[6]} (internal/cp/serve/serve.go)"

sworld 7 8 10
promote "${C[8]}"
RC=$?
check "promote: a migration keeps 30 minutes" held "under 30"
check "... and says it is a migration" said "soak: 30 minutes: a migration changed since ${C[7]} (internal/cp/store/migrations.go)"

sworld 4 8 10
promote "${C[8]}"
RC=$?
check "promote: web assets with a migration and Go among them keep 30 minutes" held "under 30"

sworld 4 6 10
promote --soak 30 "${C[6]}"
RC=$?
check "promote --soak 30: web assets only still wait 30 minutes" held "under 30"
check "... and says the flag chose it" said "soak: 30 minutes, as --soak says"

sworld 6 7 10
promote --soak 5 "${C[7]}"
check "promote --soak 5: a Go change is taken after 5 minutes, as asked" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ]' _ "$?" "$(env_image)" "$IMG@${D[7]}"

sworld 5 6 10
promote --allow-rollback "${C[6]}"
RC=$?
check "promote: production's commit not earlier than the target: 30 minutes" held "under 30"
check "... and says why" said "is not an earlier commit of main to compare with"

# Paths only under the three folders count: a rename out of one, a lookalike
# prefix, and a deploy file each keep 30. Commits 9 to 12, each over 8.
git -C "$SRC" mv web/dashboard/src/app.tsx internal/cp/app.tsx
git -C "$SRC" commit -q -m c9
C[9]="$(git -C "$SRC" rev-parse HEAD)" D[9]="sha256:$(printf '%064d' 9)"
commit_files 10 docs-evil/x.md
commit_files 11 web/dashboard-x/x.ts
commit_files 12 deploy/bin/lem-up-extra
for n in 9 10 11 12; do
  sworld $((n - 1)) "$n" 10
  promote "${C[$n]}"
  RC=$?
  check "promote: commit $n ($(git -C "$SRC" diff --name-only "${C[n - 1]}" "${C[n]}" | tr '\n' ' ')) keeps 30 minutes" held "under 30"
done

# The changed files cannot be listed (git's fetch of the trees fails).
REALGIT="$(command -v git)"
printf '#!/bin/sh\ncase " $* " in *" --filter=blob:none "*) exit 128 ;; esac\nexec %s "$@"\n' "$REALGIT" >"$SBIN/git"
chmod +x "$SBIN/git"
sworld 4 6 10
promote "${C[6]}"
RC=$?
rm -f "$SBIN/git"
check "promote: the changed files cannot be listed: 30 minutes" held "under 30"
check "... and says why" said "soak: 30 minutes: the files changed since ${C[4]} could not be listed"

# Production never takes the queue's proof: main's rule alone.
pworld
QUEUE=proven api 2 red
promote "${C[2]}"
RC=$?
check "promote: the queue proved every suite, main's go.yml red: refused" refused "not green"
pworld
QUEUE=proven api 2 cancelled
promote "${C[2]}"
RC=$?
check "promote: the queue proved every suite, main's e2e.yml run cancelled (missing): refused" refused "not green"

pworld
api 2 full
promote "${C[2]}"
check "promote: one green run of full.yml: taken" bash -c '[ "$1" = 0 ] && [ "$2" = c2 ]' _ "$?" "$(version)"
for st in fullred fulljob; do
  pworld
  api 2 "$st"
  promote "${C[2]}"
  RC=$?
  check "promote: full.yml not green ($st): refused" refused "not green"
done

# A rollback target from before e2e.yml's reuse: main ran its every lane, at
# the full size, with no reuse job; its verdict is what it was judged by then
# and what it is judged by now.
pworld
on 3
api 2 old
promote --allow-rollback "${C[2]}"
check "rollback: to a commit whose e2e.yml run is main's own whole run (no reuse job, as before): taken" \
  bash -c '[ "$1" = 0 ] && [ "$2" = c2 ]' _ "$?" "$(version)"
pworld
on 3
api 2 old-cancelled
promote --allow-rollback "${C[2]}"
RC=$?
check "rollback: ... its e2e.yml run cancelled (a newer push's, as main cancelled them): refused" \
  bash -c '[ "$1" != 0 ] && grep -q "not green" "$2" && [ "$(sed -n "s/^LEM_CONTROL_IMAGE=//p" "$3")" = "$4" ]' _ "$RC" "$T/out" "$T/etc/lem.env" "$IMG@${D[3]}"

# lem-offer-release: the engine release the dashboard offers.
export LEM_OFFER_STATE="$T/offer"
LATEST=https://github.com/lem-app/lem/releases/latest/download
SERVED="$T/etc/control/engine-release"
checked() { # VERSION N STATUS CONCLUSION [OLDER]: release-verify.yml's run on the release, and the conclusion of one before it
  jq -n --arg c "${C[$2]}" --arg s "$3" --arg r "$4" --arg o "${5:-}" '{workflow_runs: ([{head_sha: $c, status: $s, conclusion: (if $r == "" then null else $r end)}]
    + if $o == "" then [] else [{head_sha: $c, status: "completed", conclusion: $o}] end)}' \
    >"$(fxurl "https://api.test/repos/lem-app/lem/actions/workflows/release-verify.yml/runs?event=release&branch=v$1&per_page=10")"
}
latest() { # VERSION N [SIGNATURE]: GitHub's latest release, of commit N, checked as shipped
  printf 'lem-release v3\nversion %s\ncommit %s\n' "$1" "${C[$2]}" >"$(fxurl "$LATEST/lem-release.txt")"
  echo "${3:-signed}" >"$(fxurl "$LATEST/lem-release.txt.minisig")"
  checked "$1" "$2" completed success
}
oworld() { # N [OFFERED]: production on commit N, offering OFFERED (v0.3.0), of commit 1
  world off
  rm -rf "$LEM_OFFER_STATE"
  mkdir "$LEM_OFFER_STATE"
  on "$1"
  OLD="${2-v0.3.0} ${C[1]} ${C[$1]}"
  [ "$OLD" != " ${C[1]} ${C[$1]}" ] || OLD=""
  printf '%s' "$OLD" >"$SERVED"
}
offer() { (umask 077 && timeout 60 "$T/opt/lem/deploy/bin/lem-offer-release" >"$T/out" 2>&1); RC=$?; }
offers() { # VERSION: lem-control offers it, nothing restarted, lem.env as it was
  [ "$(cut -d' ' -f1 "$SERVED")" = "$1" ] && [ "$(stat -c %a "$SERVED")" = 644 ] && [ ! -s "$FX/calls" ] &&
    ! grep -q '^LEM_ENGINE_RELEASE' "$T/etc/lem.env"
}
kept() { [ "$RC" = "$1" ] && said "$2" && [ "$(cat "$SERVED")" = "$OLD" ] && [ ! -s "$FX/calls" ]; } # EXIT WHY

oworld 2
latest 0.3.1 2
offer
check "offer: a stable release of the running commit is offered, nothing restarted" offers v0.3.1
check "... verified by the image that runs, in a bare container" grep -qE \
  "^docker run --rm --name lem-bare-[0-9-]+ --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 10001:10001 --volume [^ ]+:/release:ro --entrypoint lem-control $IMG@${D[2]} verify-release /release$" "$FX/docker.log"
check "... each answer waited for so long and no longer" test ! -e "$FX/unlimited"
check "... within a minute" grep -q "^parent timeout 60 docker run " "$FX/docker.log"
check "... which is removed by its name" bash -c 'n="$(sed -n "s/.*--name \(lem-bare-[0-9-]*\).*/\1/p" "$1")" && [ -n "$n" ] && grep -qx "docker rm -f $n" "$1"' _ "$FX/docker.log"
: >"$FX/curl.log"
offer
check "offer: again: the manifest alone is asked for" bash -c '[ "$1" = 0 ] && [ "$(cat "$2")" = "$3/lem-release.txt" ]' _ "$RC" "$FX/curl.log" "$LATEST"
oworld 3 ""
latest 0.3.1 2
offer
check "offer: none offered before, production on a later commit: offered" offers v0.3.1
mv "$SRC" "$SRC.away"
offer
mv "$SRC.away" "$SRC"
check "... and main's history is not asked for again" bash -c '[ "$1" = 0 ] && [ ! -s "$2" ]' _ "$RC" "$T/out"
oworld 2
rm "$SERVED"
latest 0.3.1 2
offer
check "offer: no file yet: offered" offers v0.3.1
oworld 2 v0.9.0
latest 0.10.0 2
offer
check "offer: 0.10.0 is newer than 0.9.0" offers v0.10.0

oworld 1
latest 0.3.1 2
offer
check "offer: published before its commit is promoted: waits" kept 0 "does not have its commit ${C[2]}"
api 2 green
image 2
staging_runs 2 45
promote "${C[2]}"
: >"$FX/calls"
offer
check "... and is offered once lem-promote has taken it" offers v0.3.1
oworld 5
latest 0.3.1 3
offer
check "offer: a release of a commit production does not have: waits" kept 0 "does not have its commit ${C[3]}"
oworld 2
latest 0.3.1 2
sed -i "s|^LEM_CONTROL_IMAGE=.*|LEM_CONTROL_IMAGE=$IMG@${D[2]}|" "$T/etc/lem.env"
echo "$IMG@${D[1]}" >"$FX/running"
printf '%s' "${OLD/${C[2]}/${C[1]}}" >"$SERVED"
OLD="$(cat "$SERVED")"
offer
check "offer: a promotion half done: the commit that runs counts, not lem.env's" kept 0 "production's ${C[1]} does not have its commit ${C[2]}"
oworld 2
latest 0.3.1 2
sed -i "s|^LEM_CONTROL_IMAGE=.*|LEM_CONTROL_IMAGE=$IMG@${D[3]}|" "$T/etc/lem.env"
offer
check "... and the image that runs verifies" bash -c '[ "$1" = 0 ] && grep -q "$2 verify-release" "$3" && ! grep -q "$4 verify-release" "$3"' \
  _ "$RC" "${D[2]}" "$FX/docker.log" "${D[3]}"

oworld 1
printf 'v0.3.1 %s %s' "${C[2]}" "${C[3]}" >"$SERVED"
latest 0.3.1 2
offer
check "offer: production rolled back below the offered release: withdrawn" \
  bash -c '[ "$1" = 0 ] && [ -f "$2" ] && [ ! -s "$2" ]' _ "$RC" "$SERVED"
check "... and says so" said "v0.3.1 is no longer offered"
check "... and why the latest, the same one, is not offered again" said "v0.3.1 is published, and production's ${C[1]} does not have"
printf 'v0.3.1 %s %s' "${C[2]}" "${C[3]}" >"$SERVED"
rm "$(fxurl "$LATEST/lem-release.txt")"
offer
check "offer: ... with GitHub down: withdrawn, and not said to have changed nothing" \
  bash -c '[ "$1" = 1 ] && [ ! -s "$2" ] && grep -q "served no lem-release.txt of the latest release; no new release is offered" "$3" && ! grep -q "nothing changed" "$3"' \
  _ "$RC" "$SERVED" "$T/out"
oworld 3
printf 'v0.3.1 %s %s' "${C[2]}" "${C[2]}" >"$SERVED"
latest 0.3.1 2
offer
check "offer: production moved on: the release stays, checked against its new commit" \
  test "$(cat "$SERVED")" = "v0.3.1 ${C[2]} ${C[3]}"

oworld 2
latest 0.3.1-rc.1 2
offer
check "offer: a candidate is refused, signed as it is" kept 1 "v0.3.1-rc.1 is not a stable release"
oworld 2
latest 0.3.1 2 forged
offer
check "offer: a release that does not verify is refused" kept 1 "does not verify: release: signed by no pinned key"
oworld 2
latest 0.3.1 2
rm "$(fxurl "$LATEST/lem-release.txt.minisig")"
offer
check "offer: a release with no signature is refused" kept 1 "served no lem-release.txt.minisig"
oworld 2
offer
check "offer: a tag with nothing published (GitHub has no release) changes nothing" kept 1 "served no lem-release.txt"
oworld 2
latest 0.3.1 2
head -c 20000 /dev/zero >>"$(fxurl "$LATEST/lem-release.txt")"
offer
check "offer: a manifest over 16 KB is not taken" kept 1 "served no lem-release.txt"
oworld 2
latest 0.2.9 2
offer
check "offer: never an older release" kept 1 "the latest release v0.2.9 is older than v0.3.0, offered before"
oworld 2 ""
latest 0.3.1 2
offer
printf '%s' "$OLD" >"$SERVED"
latest 0.2.9 2
offer
check "offer: ... nor than one offered before and withdrawn since" kept 1 "the latest release v0.2.9 is older than v0.3.1, offered before"
latest 0.3.1 2
offer
check "... which itself is offered again" offers v0.3.1
echo v99.0.0 >"$LEM_OFFER_STATE/highest"
OLD="$(cat "$SERVED")"
offer
check "offer: a highest release above every one there is: a failure that names its file" kept 1 "offered before ($SERVED, $LEM_OFFER_STATE/highest)"
oworld 2
latest 0.3.1 2
echo v99.0.0 >"$LEM_OFFER_STATE/highest"
offer
check "... with a release waiting too" kept 1 "the latest release v0.3.1 is older than v99.0.0"
for bad in "zzz garbage" v0.3 ""; do
  oworld 2
  latest 0.3.1 2
  echo "$bad" >"$LEM_OFFER_STATE/highest"
  offer
  check "offer: a highest release that is none ('$bad') is ignored" offers v0.3.1
  check "... and says so" said "$LEM_OFFER_STATE/highest names no release vX.Y.Z: ignored"
  check "... and is written anew" test "$(cat "$LEM_OFFER_STATE/highest")" = v0.3.1
done
oworld 2
latest 0.3.1 2
mkdir "$LEM_OFFER_STATE/highest"
offer
check "offer: a directory where the highest release goes: refused" kept 1 "$LEM_OFFER_STATE/highest is not a regular file"
seed() { LEM_ENV="$T/etc/lem.env" bash -c '. "$1/deploy/bin/lem-common.sh"; lem_load; lem_offer_seed' _ "$T/opt/lem"; } # as provision.sh does
oworld 2 ""
rm -rf "$LEM_OFFER_STATE"
seed
check "offer: provisioned with no release set: no highest one" test ! -e "$LEM_OFFER_STATE/highest"
echo LEM_ENGINE_RELEASE=v0.3.0 >>"$T/etc/lem.env"
seed
sed -i '/^LEM_ENGINE_RELEASE=/d' "$T/etc/lem.env"
latest 0.2.9 2
offer
check "offer: the very first run offers nothing older than lem.env did at provisioning" kept 1 "the latest release v0.2.9 is older than v0.3.0"
echo v0.3.1 >"$LEM_OFFER_STATE/highest"
echo LEM_ENGINE_RELEASE=v0.3.0 >>"$T/etc/lem.env"
seed
check "... and provisioning again does not lower it" test "$(cat "$LEM_OFFER_STATE/highest")" = v0.3.1
oworld 2
latest 0.3.1 2
mv "$SRC" "$SRC.away"
sed -i "s/^commit .*/commit ${C[1]}/" "$(fxurl "$LATEST/lem-release.txt")"
offer
mv "$SRC.away" "$SRC"
check "offer: main's history cannot be read: nothing changes" kept 1 "could not tell from main's history"

oworld 2
latest 0.3.1 2
checked 0.3.1 2 in_progress ""
offer
check "offer: release-verify.yml still runs: waits" kept 0 "has not finished on v0.3.1"
echo '{"workflow_runs": []}' >"$(fxurl "https://api.test/repos/lem-app/lem/actions/workflows/release-verify.yml/runs?event=release&branch=v0.3.1&per_page=10")"
offer
check "offer: ... has not started: waits" kept 0 "has not finished on v0.3.1"
checked 0.3.1 2 completed failure
offer
check "offer: ... failed: refused" kept 1 "did not pass on v0.3.1"
checked 0.3.1 2 completed failure success
offer
check "offer: ... failed after it had passed: refused" kept 1 "did not pass on v0.3.1"
checked 0.3.1 3 completed success
offer
check "offer: ... passed on another commit: waits" kept 0 "has not finished on v0.3.1"
rm "$(fxurl "https://api.test/repos/lem-app/lem/actions/workflows/release-verify.yml/runs?event=release&branch=v0.3.1&per_page=10")"
offer
check "offer: ... GitHub's API does not answer: nothing changes" kept 1 "could not read release-verify.yml's run"

oworld 2
latest 0.3.1 2
touch "$LEM_OFFER_STATE/paused"
offer
check "offer: paused: nothing changes" kept 0 "paused ("
oworld 2
latest 0.3.1 2
echo 'touch "$LEM_OFFER_STATE/paused"' >"$FX/during"
offer
check "offer: paused while a run verifies: nothing changes" kept 0 "paused meanwhile"
oworld 2
latest 0.3.1 2
echo 'printf v0.2.9 >"$LEM_ETC/control/engine-release"' >"$FX/during"
offer
OLD=v0.2.9
check "offer: another release written while a run verifies: it stays" kept 0 "was changed meanwhile"
rm "$FX/during"
offer
check "... and with no pause the next run goes back to the latest" offers v0.3.1
for line in v0.3.1 "v0.3.1 garbage ${C[2]}" "v0.3.1 $(printf '%040d' 7) ${C[1]}" v0.9.0; do
  oworld 2
  OLD="$line"
  printf '%s' "$OLD" >"$SERVED"
  offer
  check "offer: '$line' written by hand, GitHub down: it stays" kept 1 "served no lem-release.txt of the latest release; no new release is offered"
  latest 0.3.1 2
  offer
  check "... until a release is verified" test "$(cat "$SERVED")" = "v0.3.1 ${C[2]} ${C[2]}"
done
git -C "$SRC" tag -a -m v0.3.1 v0.3.1 "${C[2]}"
for line in v0.3.1 $'v0.3.1\n' "v0.3.1 garbage" "v0.3.1 $(printf '%040d' 7) ${C[2]}"; do
  oworld 1
  printf '%s' "$line" >"$SERVED"
  latest 0.3.1 2
  offer
  check "offer: '$line' written by hand, production without its commit: withdrawn" \
    bash -c '[ "$1" = 0 ] && [ ! -s "$2" ] && grep -q "v0.3.1 is no longer offered" "$3"' _ "$RC" "$SERVED" "$T/out"
done
oworld 2
OLD=v0.3.1
printf '%s' "$OLD" >"$SERVED"
latest 0.3.1 2 forged
offer
check "offer: ... production with its commit: it stays, and is not taken for verified" kept 1 "does not verify"
git -C "$SRC" tag -d v0.3.1 >/dev/null
oworld 2
rm "$FX/rev.${D[2]}"
latest 0.3.1 2
offer
check "offer: the image that runs names no commit: nothing changes" kept 1 "offer-release: $IMG@${D[2]} names no commit"
oworld 2
latest 0.3.1 2
checked 0.3.1 2 completed success failure
offer
check "offer: release-verify.yml passed after it had failed: offered" offers v0.3.1
for kind in directory FIFO; do
  oworld 2
  latest 0.3.1 2
  rm "$SERVED"
  if [ "$kind" = FIFO ]; then mkfifo "$SERVED"; else mkdir "$SERVED"; fi
  offer
  check "offer: a $kind where the file goes: refused, and says so" \
    bash -c '[ "$1" = 1 ] && grep -q "engine-release is not a regular file" "$2" && ! grep -q "now offers" "$2"' _ "$RC" "$T/out"
  rm -rf "$SERVED"
done
oworld 2
latest 0.3.1 2
exec {held}>"$LEM_OFFER_STATE/lock"
flock -n "$held"
offer
exec {held}>&-
check "offer: one run at a time" kept 0 "another run holds"
oworld 2
latest 0.3.1 2
chmod 0555 "$T/etc/control"
offer
chmod 0755 "$T/etc/control"
check "offer: the file cannot be written: nothing changes" kept 1 "could not write"
oworld 2
latest 0.3.1 2
mkdir "$LEM_OFFER_STATE/highest.new"
offer
check "offer: the highest release offered cannot be recorded: nothing changes" kept 1 "could not write $LEM_OFFER_STATE/highest"
oworld 2
latest 0.3.1 2
touch "$FX/stopped"
offer
check "offer: lem-control does not run (a restore): nothing changes" kept 1 "lem-control does not run"

for mark in env marker image role; do
  oworld 2
  latest 0.3.1 2
  : >"$FX/curl.log"
  case "$mark" in
    env) sed -i 's/^LEM_STAGING=off/LEM_STAGING=on/' "$T/etc/lem.env" ;;
    marker) echo app.test >"$LEM_STAGING_MARKER" ;;
    image) sed -i "s/^LEM_CONTROL_IMAGE=.*/LEM_CONTROL_IMAGE=${D[2]}/" "$T/etc/lem.env" ;;
    role) sed -i 's/^LEM_ROLE=cp/LEM_ROLE=turn\nLEM_BYTE_STOP_GB=1\nLEM_WARN_PORT=9201\nLEM_TURN_TOTAL_QUOTA=1/' "$T/etc/lem.env" ;;
  esac
  offer
  check "offer: staging, a release's own image or the TURN instance ($mark): nothing done" kept 0 ""
  check "... and nothing asked" asked_nothing
done

seams() {
  env -u LEM_TEST LEM_COSIGN=/bin/true LEM_GITHUB_API=https://elsewhere.test LEM_STAGING_MARKER=/tmp/m LEM_TEST_CRASH=env \
    bash -c '. "$1/deploy/bin/lem-common.sh"; . "$1/deploy/bin/lem-deploy.sh"; echo "$LEM_GITHUB_API ${LEM_COSIGN:-unset} $LEM_STAGING_MARKER ${LEM_TEST_CRASH:-unset}"' _ "$T/opt/lem"
}
check "outside the harness, the test seams are ignored" \
  test "$(seams)" = "https://api.github.com unset /etc/lem/staging-instance unset"

echo "staging-test: $fails failed"
[ "$fails" = 0 ]
