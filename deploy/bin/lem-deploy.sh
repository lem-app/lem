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
# Deploying a development build of main (docs/operations/staging.md):
# sourced by lem-staging-pull (the staging instance, every 5 minutes) and
# lem-promote (production, by a person), after lem-common.sh and lem_load,
# so that both take the same steps: production runs the code path staging
# ran first.
#
#   - which commit: main's, with the full tier green on it (lem-green, the
#     rule release-check.yml applies), read from GitHub's public API with no
#     token, each answer kept with its ETag so an unchanged one is asked
#     with If-None-Match;
#   - which image: ghcr.io/lem-app/lem-control:main-<commit>, resolved to
#     its digest, verified with cosign (pinned in deploy/pins.env): signed
#     by .github/workflows/publish-main.yml on refs/heads/main of
#     lem-app/lem, for that very commit, on a push; then pulled by digest,
#     and its revision label checked;
#   - which bundle: the same commit's tree, fetched with git (content
#     addressed: the tree is the commit's, or the fetch fails), made the
#     whole of /opt/lem;
#   - the switch: a backup (lem-backup) when the image migrates the
#     database (lem-promote: always), the variables file and the bundle
#     kept, LEM_CONTROL_IMAGE set to the digest, lem-up, then the checks
#     the operators make (lem-control running with no restart, its
#     "listening" line, /healthz 200). Unhealthy: back to the kept file,
#     bundle and image, unless a migration may have run; then it stays as it
#     is and says so (never an image swap across a migration:
#     docs/operations/upgrade.md, "Rolling back").
#
# Settings (the defaults are the hosted service's; the tests set their own):
#   LEM_DEPLOY_DIR     this command's state (lem-staging-pull and lem-promote set it)
#   LEM_OPT            the bundle to switch (default: LEM_BUNDLE, /opt/lem)
#   LEM_GITHUB_API LEM_REGISTRY LEM_GIT_URL   where to ask
#   LEM_COSIGN         a cosign binary to use instead of the pinned one (tests)
#   LEM_HEALTH_TIMEOUT seconds lem-control has to become healthy (default 120)
#   LEM_TEST_CLOCK     a file holding the time (tests: the fake clock)
# ---------------------------------------------------------------------------

LEM_REPO=lem-app/lem
LEM_DEV_IMAGE=ghcr.io/lem-app/lem-control
LEM_DEV_WORKFLOW=.github/workflows/publish-main.yml
# The certificate cosign checks: this workflow file, on main, of this
# repository, by GitHub's OIDC issuer.
LEM_DEV_IDENTITY="https://github.com/$LEM_REPO/$LEM_DEV_WORKFLOW@refs/heads/main"
LEM_DEV_ISSUER=https://token.actions.githubusercontent.com
LEM_GITHUB_API="${LEM_GITHUB_API:-https://api.github.com}"
LEM_REGISTRY="${LEM_REGISTRY:-https://ghcr.io}"
LEM_GIT_URL="${LEM_GIT_URL:-https://github.com/$LEM_REPO.git}"
LEM_OPT="${LEM_OPT:-$LEM_BUNDLE}"
LEM_HEALTH_TIMEOUT="${LEM_HEALTH_TIMEOUT:-120}"
# How long a healthy lem-control is watched for a restart before it counts.
LEM_HEALTH_SETTLE="${LEM_HEALTH_SETTLE:-15}"

# shellcheck source=lem-green
. "$(dirname "${BASH_SOURCE[0]}")/lem-green"

# The clock: the test's file when set.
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

# lem_deploy_tools: what the steps need on the host.
lem_deploy_tools() {
  local t
  for t in curl jq git flock tar sha256sum docker; do
    command -v "$t" >/dev/null 2>&1 || lem_die "$t is not installed on this host (deploy/host/provision.sh installs it)"
  done
}

# ---- GitHub's API, without a token ----------------------------------------
# Unauthenticated, GitHub allows 60 requests an hour from one address. Each
# answer is kept with its ETag; asking again sends If-None-Match, and an
# unchanged answer comes back 304 with no body. A refusal for the limit (403,
# 429) fails the run; the next one tries again.
# lem_header FILE NAME: the value of the response header NAME (any case).
lem_header() { tr -d '\r' <"$1" | sed -n "s/^$2: *//Ip" | tail -1; }
lem_api() { # PATH below the API root; prints the body
  local url="$LEM_GITHUB_API/$1" dir="$LEM_DEPLOY_DIR/http" key hdr body code etag
  key="$(printf '%s' "$url" | sha256sum | cut -c1-32)"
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

# The runs of main's workflows as lem-green reads them, keyed by check
# suite: path, check suite, status, conclusion, created, event, commit.
LEM_JQ_RUNS='.workflow_runs[] | [.path, (.check_suite_id | tostring), .status, (.conclusion // "-"), .created_at, .event, .head_sha] | @tsv'
# The jobs on a commit (its check runs), keyed by check suite.
LEM_JQ_CHECKS='.check_runs[] | [(.check_suite.id | tostring), .name, (.conclusion // "-")] | @tsv'

# lem_commit_green SHA RUNS.tsv: lem-green's rule on SHA, its jobs read from
# the commit's check runs (one request). Prints why not, on failure.
lem_commit_green() {
  local jobs rc=0
  jobs="$(mktemp)"
  if ! lem_api "repos/$LEM_REPO/commits/$1/check-runs?per_page=100&filter=all" | jq -r "$LEM_JQ_CHECKS" >"$jobs"; then
    rm -f "$jobs"
    echo "could not read the jobs on $1"
    return 2
  fi
  LEM_GREEN_JOBS="$jobs" lem_green_judge "$1" "$2" lem_green_jobs_file 2>&1 || rc=$?
  rm -f "$jobs"
  return "$rc"
}

# lem_on_main SHA: SHA is main's head or behind it (one request).
lem_on_main() {
  local st
  st="$(lem_api "repos/$LEM_REPO/compare/main...$1" | jq -r .status)" || return 2
  case "$st" in identical | behind) return 0 ;; esac
  echo "$1 is not on main (main...$1: $st)"
  return 1
}

# lem_ahead OLD NEW: NEW is a later commit than OLD (one request).
lem_ahead() {
  local st
  st="$(lem_api "repos/$LEM_REPO/compare/$1...$2" | jq -r .status)" || return 2
  [ "$st" = ahead ]
}

# ---- the image -------------------------------------------------------------
# lem_image_digest SHA prints the digest the tag main-SHA names now.
# Returns 3 when there is no such tag (yet).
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

# lem_cosign prints the pinned cosign (deploy/pins.env), installing it the
# first time: downloaded from the project's release, kept only if its
# SHA-256 is the pinned one.
lem_cosign() {
  if [ -n "${LEM_COSIGN:-}" ]; then echo "$LEM_COSIGN"; return 0; fi
  local v sum dir bin
  v="$(sed -n 's/^COSIGN_VERSION=\(v[0-9][0-9.]*\)$/\1/p' "$LEM_PINS")"
  sum="$(sed -n 's/^COSIGN_LINUX_AMD64_SHA256=\([0-9a-f]\{64\}\)$/\1/p' "$LEM_PINS")"
  [ -n "$v" ] && [ -n "$sum" ] || { echo "$LEM_PINS pins no cosign"; return 1; }
  [ "$(uname -m)" = x86_64 ] || { echo "the pinned cosign is linux/amd64's; this host is $(uname -m)"; return 1; }
  dir=/usr/local/lib/lem bin="/usr/local/lib/lem/cosign-$v"
  if [ -x "$bin" ] && echo "$sum  $bin" | sha256sum -c --status; then echo "$bin"; return 0; fi
  install -d -m 0755 "$dir"
  curl -fsSL --max-time 600 -o "$bin.part" "https://github.com/sigstore/cosign/releases/download/$v/cosign-linux-amd64" ||
    { rm -f "$bin.part"; echo "could not download cosign $v"; return 1; }
  if ! echo "$sum  $bin.part" | sha256sum -c --status; then
    rm -f "$bin.part"
    echo "SECURE: the downloaded cosign $v is not the pinned one (sha256 $sum); not installed"
    return 1
  fi
  chmod 0755 "$bin.part"
  mv "$bin.part" "$bin"
  lem_say "installed cosign $v at $bin"
  echo "$bin"
}

# lem_verify_image REF SHA: REF (repository@digest) carries a signature
# from publish-main.yml on refs/heads/main of lem-app/lem, made on a push of
# commit SHA. Keyless: Sigstore's root (fetched and cached by cosign)
# vouches for the certificate GitHub's OIDC token obtained; no token here.
lem_verify_image() {
  local cosign out
  cosign="$(lem_cosign)" || { echo "$cosign"; return 1; }
  install -d -m 0700 "$LEM_DEPLOY_DIR/sigstore"
  if ! out="$(HOME="${HOME:-/root}" TUF_ROOT="$LEM_DEPLOY_DIR/sigstore" "$cosign" verify \
    --certificate-identity "$LEM_DEV_IDENTITY" \
    --certificate-oidc-issuer "$LEM_DEV_ISSUER" \
    --certificate-github-workflow-repository "$LEM_REPO" \
    --certificate-github-workflow-ref refs/heads/main \
    --certificate-github-workflow-sha "$2" \
    --certificate-github-workflow-trigger push \
    --output json "$1" 2>&1 >/dev/null)"; then
    echo "SECURE: $1 is not signed by $LEM_DEV_WORKFLOW on main for $2: $(tail -3 <<<"$out" | tr '\n' ' ')"
    return 1
  fi
}

# lem_image_schema REF prints the newest migration the image holds
# (`lem-control schema`), or "unknown" (an image from before that command).
lem_image_schema() {
  local s
  s="$(docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --user 10001:10001 --entrypoint lem-control "$1" schema 2>/dev/null)" || s=""
  if [[ "$s" =~ ^[0-9]{1,6}$ ]]; then echo "$s"; else echo unknown; fi
}

# ---- the bundle --------------------------------------------------------------
# lem_fetch_tree SHA DIR: the commit's tree into DIR, by git: the objects are
# checked against their names, so the tree is that commit's or nothing.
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

# lem_sync_tree SRC DST: DST becomes exactly SRC. Each file is replaced, not
# rewritten in place (a running script keeps its own copy), and what SRC
# lacks is removed.
lem_sync_tree() {
  local p
  [ -d "$1" ] && [ -d "$2" ] && [ "$(readlink -f "$2")" != / ] || { echo "cannot sync $1 over $2"; return 1; }
  tar -C "$1" -cf - . | tar -C "$2" -xf - || { echo "could not copy $1 over $2"; return 1; }
  while IFS= read -r p; do
    if [ ! -e "$1/$p" ] && [ ! -L "$1/$p" ]; then rm -rf -- "${2:?}/$p"; fi
  done < <(cd "$2" && find . -mindepth 1 -depth -print)
}

# lem_env_set KEY VALUE: in lem.env, KEY's line becomes KEY=VALUE (added if
# absent), the file replaced whole, and still lem.env's format.
lem_env_set() {
  local tmp="$LEM_ENV.new"
  awk -v k="$1" -v v="$2" '
    index($0, k "=") == 1 { if (!d) print k "=" v; d = 1; next }
    { print }
    END { if (!d) print k "=" v }' "$LEM_ENV" >"$tmp" || return 1
  chmod 0600 "$tmp"
  lem_env_format "$tmp" || { rm -f "$tmp"; return 1; }
  mv "$tmp" "$LEM_ENV"
}

# lem_env_get KEY: KEY's value in lem.env as written.
lem_env_get() { sed -n "s/^$1=//p" "$LEM_ENV" | tail -1 | sed 's/^"\(.*\)"$/\1/'; }

# ---- health ------------------------------------------------------------------
# lem_healthy IMAGE: lem-control runs IMAGE, has not restarted, logged that
# it listens, and https://LEM_APP_HOST/healthz (through nginx, on this host)
# answers 200; then still so after LEM_HEALTH_SETTLE seconds. Waits up to
# LEM_HEALTH_TIMEOUT seconds. Prints why not.
lem_health_once() { # IMAGE; prints the state on failure; 2 = will not get better
  local id running restarts image started code
  id="$(lem_compose ps --all --quiet control 2>/dev/null | head -1)"
  [ -n "$id" ] || { echo "no lem-control container"; return 1; }
  read -r running restarts image started < <(docker inspect --format \
    '{{.State.Running}} {{.RestartCount}} {{.Config.Image}} {{.State.StartedAt}}' "$id" 2>/dev/null) ||
    { echo "cannot inspect lem-control"; return 1; }
  [ "$image" = "$1" ] || { echo "lem-control runs $image, not $1"; return 2; }
  [ "${restarts:-x}" = 0 ] || { echo "lem-control restarted $restarts times"; return 2; }
  [ "$running" = true ] || { echo "lem-control is not running"; return 1; }
  docker logs --since "$started" "$id" 2>&1 | grep -q 'lem-control: listening' ||
    { echo "lem-control has not logged that it listens"; return 1; }
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$LEM_APP_HOST:443:127.0.0.1" \
    "https://$LEM_APP_HOST/healthz" 2>/dev/null)" || code=000
  [ "$code" = 200 ] || { echo "https://$LEM_APP_HOST/healthz answered $code"; return 1; }
}
lem_healthy() {
  local deadline why rc
  deadline=$(($(lem_now) + LEM_HEALTH_TIMEOUT))
  while :; do
    rc=0
    why="$(lem_health_once "$1")" || rc=$?
    if [ "$rc" = 0 ]; then
      lem_sleep "$LEM_HEALTH_SETTLE"
      why="$(lem_health_once "$1")" && return 0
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

# ---- the switch ----------------------------------------------------------------
# lem_deploy SHA REF SAVE BACKUP: switch this instance to commit SHA's image
# REF (repository@digest) and tree. SAVE is a directory for the kept
# lem.env and bundle (its "switching" file marks a switch in progress);
# BACKUP the lem-backup file: "always:<path>" (lem-promote) or
# "migration:<path>" (only when the image migrates the database). With
# LEM_DRY_RUN=1 it prints each step and changes nothing.
# Returns 0 healthy, 1 refused or failed before the switch (nothing
# changed), 4 unhealthy and reverted, 5 unhealthy after a migration (left
# as it is), 6 unhealthy and the revert unhealthy too.
LEM_DRY_RUN="${LEM_DRY_RUN:-0}"
lem_step() { if [ "$LEM_DRY_RUN" = 1 ]; then echo "would: $*"; else lem_say "$*"; fi; }
lem_deploy() {
  local sha="$1" ref="$2" save="$3" backup="$4" prev rev new_s prev_s migrates tree why
  prev="$(lem_env_get LEM_CONTROL_IMAGE)"
  lem_step "pull $ref"
  if [ "$LEM_DRY_RUN" != 1 ]; then
    docker pull -q "$ref" >/dev/null 2>&1 || { echo "could not pull $ref"; return 1; }
    rev="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$ref" 2>/dev/null)"
    [ "$rev" = "$sha" ] || { echo "SECURE: $ref is labelled revision ${rev:-none}, not $sha"; return 1; }
    new_s="$(lem_image_schema "$ref")" prev_s="$(lem_image_schema "$prev")"
    if [ "$new_s" = unknown ] || [ "$prev_s" = unknown ]; then
      migrates=maybe
    elif [ "$new_s" -gt "$prev_s" ]; then
      migrates=yes
    elif [ "$new_s" = "$prev_s" ]; then
      migrates=no
    else
      echo "$ref holds migrations up to $new_s, and the database is at $prev_s at least: it would refuse the database"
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
    migration:*) [ "$migrates" = no ] || lem_step "back up the database (the image migrates it): lem-backup ${backup#migration:}" ;;
  esac
  lem_step "keep $LEM_ENV and the bundle $LEM_OPT in $save"
  lem_step "make $LEM_OPT the tree of $sha, set LEM_CONTROL_IMAGE=$ref, run lem-up"
  lem_step "check: lem-control running with no restart, its listening line, https://$LEM_APP_HOST/healthz 200; if not, back to $prev unless a migration ran"
  if [ "$LEM_DRY_RUN" = 1 ]; then
    rm -rf "$tree"
    return 0
  fi
  if [ "${backup%%:*}" = always ] || [ "$migrates" != no ]; then
    "$LEM_OPT/deploy/bin/lem-backup" "${backup#*:}" || { rm -rf "$tree"; echo "the backup failed: nothing changed"; return 1; }
  fi
  # The kept copies first, then the mark that a switch is under way (a run
  # cut short finds it: lem_deploy_resume); its phase says whether lem-up,
  # and so a migration, can have run yet.
  install -d -m 0700 "$save"
  rm -f "$save/switching"
  cp -p "$LEM_ENV" "$save/lem.env" &&
    tar -C "$LEM_OPT" -cf "$save/bundle.tar.part" . && mv "$save/bundle.tar.part" "$save/bundle.tar" ||
    { rm -rf "$tree"; echo "could not keep $LEM_ENV and the bundle in $save: nothing changed"; return 1; }
  printf 'commit=%s\nimage=%s\nprevious=%s\nmigrates=%s\nphase=files\n' "$sha" "$ref" "$prev" "$migrates" >"$save/switching.new"
  mv "$save/switching.new" "$save/switching"
  if ! why="$(lem_sync_tree "$tree" "$LEM_OPT")" || ! lem_env_set LEM_CONTROL_IMAGE "$ref"; then
    rm -rf "$tree"
    lem_say "the switch failed before lem-up: ${why:-could not set LEM_CONTROL_IMAGE in $LEM_ENV}"
    lem_deploy_revert "$save"
    return
  fi
  rm -rf "$tree"
  echo "phase=up" >>"$save/switching"
  "$LEM_OPT/deploy/bin/lem-up" >&2 || lem_say "lem-up failed"
  if why="$(lem_healthy "$ref")"; then
    rm -f "$save/switching"
    return 0
  fi
  lem_say "UNHEALTHY after switching to $sha: $why"
  lem_deploy_revert "$save"
}

# lem_deploy_resume SAVE: a switch was cut short (its mark is still there).
# Healthy on the new image: done (0). Otherwise reverted as an unhealthy
# switch is (lem_deploy_revert's codes). Prints the commit it was for.
lem_deploy_resume() {
  local save="$1" sha ref
  sha="$(sed -n 's/^commit=//p' "$save/switching")"
  ref="$(sed -n 's/^image=//p' "$save/switching")"
  echo "$sha"
  if [ "$(lem_env_get LEM_CONTROL_IMAGE)" = "$ref" ] && grep -qx 'phase=up' "$save/switching" &&
    lem_healthy "$ref" >/dev/null; then
    lem_say "a switch to $sha was cut short, and $sha is healthy: kept"
    rm -f "$save/switching"
    return 0
  fi
  lem_say "a switch to $sha was cut short and is not healthy: back to the kept files"
  lem_deploy_revert "$save" >&2
}

# lem_deploy_revert SAVE: after an unhealthy switch (or one cut short), back
# to the kept lem.env and bundle, unless a migration may have run (lem-up
# ran, and the image could migrate the database).
lem_deploy_revert() {
  local save="$1" sha migrates prev tree why
  sha="$(sed -n 's/^commit=//p' "$save/switching")"
  migrates="$(sed -n 's/^migrates=//p' "$save/switching")"
  prev="$(sed -n 's/^previous=//p' "$save/switching")"
  if [ "$migrates" != no ] && grep -qx 'phase=up' "$save/switching"; then
    lem_say "NOT REVERTED: the image of $sha may have migrated the database (migrates: $migrates), and the previous image would refuse it. This instance stays on $sha. Fix forward, or restore the backup taken before the switch (docs/operations/backup-restore.md) with the kept $save/lem.env and $save/bundle.tar."
    rm -f "$save/switching"
    return 5
  fi
  lem_say "reverting to $prev and the kept bundle"
  tree="$(mktemp -d)"
  tar -C "$tree" -xf "$save/bundle.tar" && why="$(lem_sync_tree "$tree" "$LEM_OPT")" || lem_say "the bundle could not be put back: ${why:-}"
  rm -rf "$tree"
  cp -p "$save/lem.env" "$LEM_ENV"
  "$LEM_OPT/deploy/bin/lem-up" >&2 || lem_say "lem-up failed"
  rm -f "$save/switching"
  if why="$(lem_healthy "$prev")"; then
    lem_say "reverted to $prev: healthy"
    return 4
  fi
  lem_say "REVERTED to $prev, and it is UNHEALTHY too: $why"
  return 6
}
