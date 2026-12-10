#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# This file is part of Lem.
#
# Lem is free software: you can redistribute it and/or modify it under
# the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# Lem is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
# or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
# Public License for more details.
#
# ---------------------------------------------------------------------------
# Tests of the staging and promotion scripts (deploy/bin/lem-staging-pull,
# lem-promote, lem-deploy.sh, lem-green), run by scripts/test/harness-test.sh
# in its container: CONTAINER ONLY. Everything outside is faked: `docker`
# (the registry, the images' labels and schemas, lem-control's state),
# `curl` (GitHub's API, the registry, the health checks, staging's page:
# answers from files, ETags honoured), `cosign` (which digest is signed by
# which workflow for which commit), the clock; lem-up and lem-backup are the
# fixture bundle's own fakes. git is real: the fixture's commits are fetched
# from a scratch repository, as from GitHub.
#
#   1. the green rule (lem-green judge): red, pending, a job missing;
#   2. lem-staging-pull: the newest green commit, never a red or pending one,
#      nothing when none; an unchanged answer asked with If-None-Match;
#      SECURE: refuses without LEM_STAGING=on, a digest not signed, signed
#      by another workflow, or a tag on an unsigned digest changes nothing;
#      revert when unhealthy, none across a migration, the backup; never
#      backwards; one run at a time; a switch cut short finished;
#   3. lem-promote: refuses staging's host, a commit not on main, one
#      staging has not run or not long enough, unless --force-untested;
#      --dry-run changes nothing; a promotion backs up and keeps the files.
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
# docker: the registry ($FX/registry: pullable references), each image's
# revision label ($FX/rev.<digest>) and schema ($FX/schema.<digest>), and
# lem-control's container: the image lem-up last started ($FX/running), its
# restarts ($FX/restarts.<digest>, default 0).
cat >"$SBIN/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >>"$FX/docker.log"
case "$1" in
  pull) grep -qxF -- "${!#}" "$FX/registry" 2>/dev/null || { echo "pull: not found" >&2; exit 1; } ;;
  image) d="${!#}"; cat "$FX/rev.${d##*@}" 2>/dev/null ;;
  run) a=("$@"); d="${a[$#-2]}"; cat "$FX/schema.${d##*@}" 2>/dev/null || exit 125 ;;
  compose) case " $* " in *" ps "*) echo cid ;; esac ;;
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
if [ "$code" = 200 ] && [ "$head" = 0 ]; then
  if [ -n "$out" ]; then cat "$f" >"$out"; else cat "$f"; fi
elif [ -n "$out" ] && [ "$out" != /dev/null ]; then
  : >"$out"
fi
[ -z "$w" ] || printf '%s' "$code"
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

# ---- the fixture: four commits of main, each a whole bundle ----------------------
# deploy/bin as this checkout has it, with lem-up and lem-backup faked (they
# log, and lem-up "starts" the image lem.env names), and VERSION naming the
# commit, so the bundle in place says which commit's tree it is.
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
echo db >"$1"
echo "lem-backup $1" >>"$FX/calls"
EOF
chmod +x "$SRC/deploy/bin/lem-up" "$SRC/deploy/bin/lem-backup"
git -C "$SRC" init -q -b main
git -C "$SRC" config user.email test@example.test
git -C "$SRC" config user.name test
git -C "$SRC" config uploadpack.allowAnySHA1InWant true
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
export LEM_GIT_URL="file://$SRC"
IMG=ghcr.io/lem-app/lem-control
ID="https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main"
NOW=1796800000

# shellcheck source=../../deploy/bin/lem-green
. "$REPO/deploy/bin/lem-green"

fxurl() { echo "$FX/http/$(printf '%s' "$1" | sed 's/[^A-Za-z0-9]/_/g')"; }
RUNS_URL="https://api.test/repos/lem-app/lem/actions/runs?branch=main&per_page=100"

# world STAGING: a fresh instance on commit 1 (image D1, schema 18): its
# lem.env, its bundle (commit 1's tree), its state; nothing in the API yet.
world() {
  rm -rf "$FX" "$T/opt" "$T/etc" "$T/state" "$T/promote" "$T/keep" "$T/runs.tsv"
  mkdir -p "$FX/http" "$T/opt/lem" "$T/etc" "$T/keep"
  : >"$FX/calls"
  : >"$FX/curl.log"
  : >"$FX/signed"
  : >"$FX/registry"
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
  echo "$IMG@${D[1]}" >"$FX/running"
  echo 18 >"$FX/schema.${D[1]}"
  mkdir -p "$T/state"
  printf 'commit=%s\nimage=%s\n' "${C[1]}" "$IMG@${D[1]}" >"$T/state/state"
  echo "$NOW" >"$LEM_TEST_CLOCK"
  echo '{"token":"t0k"}' >"$(fxurl "https://registry.test/token?scope=repository:lem-app/lem-control:pull&service=ghcr.io")"
  : >"$(fxurl https://app.test/healthz)"
  SUITE=1000
}
export LEM_ENV="$T/etc/lem.env" LEM_STAGING_STATE="$T/state" LEM_PROMOTE_STATE="$T/promote" LEM_PROMOTE_KEEP="$T/keep"

# api N STATE: commit N's runs (in $T/runs.tsv) and its check runs. STATE:
# green; red (go.yml failed); pending (e2e.yml running); jobred (every run
# green, a job of go.yml failed); nopub (no image published).
api() {
  local n="$1" st="$2" sha="${C[$1]}" wf jobs status concl c j checks="$T/checks.tsv"
  local created="2026-12-09T0$n:00:00Z"
  : >"$checks"
  while IFS='|' read -r wf jobs; do
    SUITE=$((SUITE + 1)) status=completed concl=success
    [ "$st" = red ] && [ "$wf" = go.yml ] && concl=failure
    [ "$st" = pending ] && [ "$wf" = e2e.yml ] && status=in_progress concl=""
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' ".github/workflows/$wf" "$SUITE" "$status" "$concl" "$created" push "$sha" >>"$T/runs.tsv"
    IFS=';' read -ra js <<<"$jobs"
    for j in "${js[@]}"; do
      c=success
      [ "$st" = jobred ] && [ "$j" = "go (tmux 3.2a)" ] && c=failure
      printf '%s\t%s\t%s\n' "$SUITE" "$j" "$c" >>"$checks"
    done
  done < <(lem_green_want)
  if [ "$st" != nopub ]; then
    SUITE=$((SUITE + 1))
    printf '%s\t%s\tcompleted\tsuccess\t%s\tpush\t%s\n' .github/workflows/publish-main.yml "$SUITE" "$created" "$sha" >>"$T/runs.tsv"
  fi
  jq -R -s '{check_runs: [split("\n")[] | select(. != "") | split("\t")
    | {check_suite: {id: (.[0] | tonumber)}, name: .[1], conclusion: (if .[2] == "" then null else .[2] end)}]}' "$checks" \
    >"$(fxurl "https://api.test/repos/lem-app/lem/commits/$sha/check-runs?per_page=100&filter=all")"
  # The list of main's runs, and the runs on this commit (lem-promote's).
  runs_json "$T/runs.tsv" >"$(fxurl "$RUNS_URL")"
  echo '"etag-runs"' >"$(fxurl "$RUNS_URL").etag"
  grep -F "$sha" "$T/runs.tsv" | runs_json - >"$(fxurl "https://api.test/repos/lem-app/lem/actions/runs?head_sha=$sha&per_page=100")"
}
runs_json() {
  jq -R -s '{workflow_runs: [split("\n")[] | select(. != "") | split("\t")
    | {path: .[0], check_suite_id: (.[1] | tonumber), status: .[2], conclusion: (if .[3] == "" then null else .[3] end),
       created_at: .[4], event: .[5], head_sha: .[6]}]}' "$1"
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
ahead() { echo '{"status":"ahead"}' >"$(fxurl "https://api.test/repos/lem-app/lem/compare/${C[$1]}...${C[$2]}")"; }
pull() { "$T/opt/lem/deploy/bin/lem-staging-pull" "$@" >"$T/out" 2>&1; }
env_image() { sed -n 's/^LEM_CONTROL_IMAGE=//p' "$T/etc/lem.env"; }
version() { cat "$T/opt/lem/VERSION"; }
state() { sed -n "s/^$1=//p" "$T/state/state"; }
unchanged() { # the instance is as world left it: commit 1, nothing started
  [ "$(env_image)" = "$IMG@${D[1]}" ] && [ "$(version)" = c1 ] && ! grep -q '^lem-up' "$FX/calls" &&
    ! grep -q '^docker pull' "$FX/docker.log" 2>/dev/null && [ "$(state commit)" = "${C[1]}" ]
}
deployed() { # N: commit N's image and tree in place, started once, recorded
  [ "$(env_image)" = "$IMG@${D[$1]}" ] && [ "$(version)" = "c$1" ] && [ "$(cat "$FX/running")" = "$IMG@${D[$1]}" ] &&
    [ "$(state commit)" = "${C[$1]}" ] && [ "$(state status)" = ok ]
}
fails_with() { ! "$@"; }
refused() { [ "$RC" != 0 ] && grep -q -- "$1" "$T/out" && unchanged; }

# ---- 1. the green rule -------------------------------------------------------------
world on
api 2 green
api 3 red
api 4 pending
lg() { (LEM_GREEN_JOBS="$T/jobs.tsv" && lem_green_judge "$1" "$T/runs.tsv" lem_green_jobs_file 2>/dev/null); }
jq -r '.check_runs[] | [(.check_suite.id | tostring), .name, (.conclusion // "-")] | @tsv' \
  "$(fxurl "https://api.test/repos/lem-app/lem/commits/${C[2]}/check-runs?per_page=100&filter=all")" >"$T/jobs.tsv"
check "green rule: every workflow and job green is green" lg "${C[2]}"
check "green rule: a failed workflow is not green" fails_with lg "${C[3]}"
check "green rule: a workflow still running is not green" fails_with lg "${C[4]}"
check "green rule: a commit with no runs is not green" fails_with lg "${C[1]}"
grep -v $'\tgo (tmux 3.2a)\t' "$T/jobs.tsv" >"$T/jobs.x" && mv "$T/jobs.x" "$T/jobs.tsv"
check "green rule: a run green without one of its jobs is not green" fails_with lg "${C[2]}"
sed -i 's/\tpush\t/\tpull_request\t/' "$T/runs.tsv"
check "green rule: a pull request's runs never count" fails_with lg "${C[2]}"

# ---- 2. lem-staging-pull ---------------------------------------------------------
world off
api 2 green
image 2
ahead 1 2
pull
rc=$?
check "SECURE: without LEM_STAGING=on, lem-staging-pull refuses" test "$rc" != 0
check "SECURE: ... and asks nothing and changes nothing" bash -c '[ ! -s "$1" ] && grep -q "REFUSED" "$2"' _ "$FX/curl.log" "$T/out"
check "SECURE: ... the instance is untouched" unchanged

world on
api 2 green
api 3 red
image 2
image 3
ahead 1 2
pull
check "newest green: exits 0" test "$?" = 0
check "newest green: the red newest commit skipped, commit 2 deployed (image, tree, state)" deployed 2
check "newest green: verified for commit 2 with publish-main.yml's identity" \
  grep -qF -- "--certificate-identity $ID --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-github-workflow-repository lem-app/lem --certificate-github-workflow-ref refs/heads/main --certificate-github-workflow-sha ${C[2]} --certificate-github-workflow-trigger push --output json $IMG@${D[2]}" "$FX/cosign.log"
check "newest green: pulled by digest" grep -qx "docker pull -q $IMG@${D[2]}" "$FX/docker.log"
check "newest green: no backup (the image migrates nothing)" bash -c '! grep -q "^lem-backup" "$1"' _ "$FX/calls"
check "status: names the commit running" bash -c '"$1" status | grep -q "^commit: *$2"' _ "$T/opt/lem/deploy/bin/lem-staging-pull" "${C[2]}"
: >"$FX/curl.log"
pull
check "unchanged: a second run changes nothing" deployed 2
check "unchanged: main's runs asked again with If-None-Match (304)" grep -qF "$RUNS_URL [If-None-Match]" "$FX/curl.log"
check "unchanged: at most two API requests" test "$(grep -c '^https://api.test/' "$FX/curl.log")" -le 2

world on
api 2 pending
image 2
ahead 1 2
pull
check "pending: a commit whose runs have not finished is not deployed" unchanged
world on
api 2 red
api 3 jobred
api 4 nopub
image 2
image 3
ahead 1 3
pull
check "no green commit: exits 0" test "$?" = 0
check "no green commit: nothing changes" unchanged
check "no green commit: the commit green but for one job was judged by its jobs" grep -qF "commits/${C[3]}/check-runs" "$FX/curl.log"
check "no green commit: a commit with no image published is not a candidate" bash -c '! grep -qF "main-$1" "$2"' _ "${C[4]}" "$FX/curl.log"

world on
api 2 green
image 2
ahead 1 2
: >"$FX/signed"
pull
rc=$?
check "SECURE: an image with no signature is refused (exit 1)" test "$rc" = 1
check "SECURE: ... and nothing changes" unchanged
check "SECURE: ... the error is kept for status" bash -c '[[ "$(sed -n "s/^last_error=//p" "$1")" == *"SECURE:"* ]]' _ "$T/state/state"

world on
api 2 green
image 2
ahead 1 2
echo "$IMG@${D[2]} https://github.com/lem-app/lem/.github/workflows/other.yml@refs/heads/main ${C[2]}" >"$FX/signed"
pull
check "SECURE: an image signed by another workflow is refused, nothing changes" bash -c '[ "$1" = 1 ] && "$2"' _ "$?" true
check "SECURE: ... (the instance)" unchanged

world on
api 2 green
image 2
ahead 1 2
# The tag moved to a digest nobody signed (D9); commit 2's signed D2 is elsewhere.
echo "docker-content-digest: sha256:$(printf '%064d' 9)" >"$(fxurl "https://registry.test/v2/lem-app/lem-control/manifests/main-${C[2]}").headers"
echo "$IMG@sha256:$(printf '%064d' 9)" >>"$FX/registry"
pull
check "SECURE: a tag naming an unsigned digest is refused (exit 1)" test "$?" = 1
check "SECURE: ... nothing pulled, nothing changes" unchanged

world on
api 2 green
image 2
ahead 1 2
echo "${C[3]}" >"$FX/rev.${D[2]}"
pull
check "SECURE: an image labelled with another commit is refused, nothing switched" bash -c '[ "$1" = 1 ] && [ "$(sed -n "s/^LEM_CONTROL_IMAGE=//p" "$2")" = "$3" ]' _ "$?" "$T/etc/lem.env" "$IMG@${D[1]}"

world on
api 2 green
image 2
ahead 1 2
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

world on
api 2 green
image 2
ahead 1 2
echo 19 >"$FX/schema.${D[2]}"
echo 1 >"$FX/restarts.${D[2]}"
pull
check "unhealthy after a migration: exit 1" test "$?" = 1
check "unhealthy after a migration: backed up first" grep -q "^lem-backup $T/state/backups/lem-control-pre-${C[2]:0:7}.tar" "$FX/calls"
check "unhealthy after a migration: NOT reverted (image 2, commit 2's tree)" bash -c '[ "$1" = "$2" ] && [ "$3" = c2 ]' _ "$(env_image)" "$IMG@${D[2]}" "$(version)"
check "unhealthy after a migration: lem-up ran once" test "$(grep -c '^lem-up' "$FX/calls")" = 1
check "unhealthy after a migration: status says so" bash -c '[[ "$1" == *"DOWN after a migration"* ]]' _ "$(state status)"

world on
api 3 green
api 4 green
image 3
image 4
ahead 1 4
echo 19 >"$FX/schema.${D[4]}"
echo stray >"$T/opt/lem/deploy/stray"
pull
check "a migration, healthy: deployed" deployed 4
check "a migration, healthy: backed up first" grep -q "^lem-backup" "$FX/calls"
check "a migration, healthy: a file not in commit 4's tree is gone from the bundle" test ! -e "$T/opt/lem/deploy/stray"

world on
api 2 green
image 2
echo '{"status":"behind"}' >"$(fxurl "https://api.test/repos/lem-app/lem/compare/${C[1]}...${C[2]}")"
pull
check "never backwards: a green commit behind the one running is not deployed" unchanged

world on
api 2 green
image 2
ahead 1 2
flock -n "$T/state/lock" sleep 20 &
holder=$!
for _ in $(seq 50); do flock -n "$T/state/lock" true 2>/dev/null || break; sleep 0.1; done
pull
check "lock: a second run waits for nothing, exits 0" test "$?" = 0
check "lock: ... and asks nothing" test ! -s "$FX/curl.log"
check "lock: ... and changes nothing" unchanged
kill "$holder" 2>/dev/null
wait "$holder" 2>/dev/null

world on
api 2 green
image 2
ahead 1 2
# A run cut short after lem-up started image 2 (healthy): the next one keeps it.
mkdir -p "$T/state/previous"
cp "$T/etc/lem.env" "$T/state/previous/lem.env"
tar -C "$T/opt/lem" -cf "$T/state/previous/bundle.tar" .
printf 'commit=%s\nimage=%s\nprevious=%s\nmigrates=no\nphase=files\nphase=up\n' "${C[2]}" "$IMG@${D[2]}" "$IMG@${D[1]}" >"$T/state/previous/switching"
sed -i "s|^LEM_CONTROL_IMAGE=.*|LEM_CONTROL_IMAGE=$IMG@${D[2]}|" "$T/etc/lem.env"
echo "$IMG@${D[2]}" >"$FX/running"
pull
check "cut short, healthy: the switch is kept and recorded" bash -c '[ "$1" = "$2" ] && [ ! -e "$3" ]' _ "$(state commit)" "${C[2]}" "$T/state/previous/switching"

# ---- 3. lem-promote ---------------------------------------------------------------
promote() { "$T/opt/lem/deploy/bin/lem-promote" "$@" >"$T/out" 2>&1; }
staging_runs() { # N MINUTES: staging's page says it runs commit N's image since MINUTES ago
  echo "<!doctype html><meta name=\"lem-staging\" content=\"${C[$1]} ${D[$1]} $(date -u -d "@$((NOW - $2 * 60))" +%Y-%m-%dT%H:%M:%SZ)\">" \
    >"$(fxurl https://staging.test/)"
}
pworld() {
  world off
  api 2 green
  image 2
  echo '{"status":"behind"}' >"$(fxurl "https://api.test/repos/lem-app/lem/compare/main...${C[2]}")"
  : >"$(fxurl https://staging.test/healthz)"
}

world on
promote "${C[2]}"
RC=$?
check "promote: refuses on the staging instance (LEM_STAGING=on)" refused "REFUSED"

pworld
echo '{"status":"diverged"}' >"$(fxurl "https://api.test/repos/lem-app/lem/compare/main...${C[2]}")"
staging_runs 2 60
promote "${C[2]}"
RC=$?
check "promote: refuses a commit not on main" refused "not on main"

pworld
api 3 red
image 3
echo '{"status":"behind"}' >"$(fxurl "https://api.test/repos/lem-app/lem/compare/main...${C[3]}")"
promote "${C[3]}"
RC=$?
check "promote: refuses a commit whose full tier is not green" refused "not green"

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
staging_runs 2 10
: >"$(fxurl https://staging.test/healthz)"
echo 503 >"$(fxurl https://staging.test/healthz).code"
promote --soak 5 "${C[2]}"
RC=$?
check "promote: refuses while staging is unhealthy" refused "healthz answered 503"

pworld
staging_runs 2 45
: >"$(fxurl https://staging.test/healthz)"
promote --dry-run "${C[2]}"
check "promote --dry-run: exits 0, prints the steps" bash -c '[ "$1" = 0 ] && grep -q "^would: back up the database: lem-backup" "$2"' _ "$?" "$T/out"
check "promote --dry-run: changes nothing" unchanged
check "promote --dry-run: keeps nothing" test -z "$(ls -A "$T/keep")"

pworld
staging_runs 2 45
: >"$(fxurl https://staging.test/healthz)"
promote "${C[2]}"
check "promote: a tested commit is deployed" bash -c '[ "$1" = 0 ] && [ "$2" = "$3" ] && [ "$4" = c2 ]' _ "$?" "$(env_image)" "$IMG@${D[2]}" "$(version)"
check "promote: backed up first, to keep/lem-control-pre-<commit7>.tar" \
  bash -c 'head -1 "$1" | grep -qx "lem-backup $2/lem-control-pre-${3:0:7}.tar"' _ "$FX/calls" "$T/keep" "${C[2]}"
check "promote: lem.env and the bundle kept under the commit's name" \
  bash -c '[ -f "$1.pre-${3:0:7}" ] && tar -tf "$2/lem-bundle-pre-${3:0:7}.tar" ./VERSION >/dev/null' _ "$T/etc/lem.env" "$T/keep" "${C[2]}"

pworld
staging_runs 1 600
: >"$(fxurl https://staging.test/healthz)"
echo 1 >"$FX/restarts.${D[2]}"
promote --force-untested "${C[2]}"
check "promote --force-untested: staging not asked, unhealthy and no migration: reverted (exit 1)" \
  bash -c '[ "$1" != 0 ] && [ "$2" = "$3" ] && [ "$4" = c1 ] && ! grep -q "^https://staging.test/$" "$5"' _ "$?" "$(env_image)" "$IMG@${D[1]}" "$(version)" "$FX/curl.log"

echo "staging-test: $fails failed"
[ "$fails" = 0 ]
