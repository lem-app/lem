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
# Sourced by the harness scripts (e2e.sh, runtime-e2e.sh, go-test.sh,
# e2e-clean.sh). How Lem's images are built without filling the disk:
#
# - one BuildKit builder of Lem's own, LEM_BUILDER (default "lem", the
#   docker-container driver), so its cache is Lem's alone: BuildKit's
#   garbage collection keeps it under LEM_BUILD_CACHE_MAX (default 12 GiB),
#   and after every build the scripts prune it to that bound, on that
#   builder only. Nothing here prunes the default builder, other builders,
#   or anything not Lem's (no `docker builder prune`, no `system prune`);
# - per-checkout image tags (lem-e2e/*:dev-<id>, lem-rt-*:local-<id>,
#   lem-go-test:local-<id>, <id> = LEM_CHECKOUT_ID below), shared by every
#   lane and run of one checkout and by no other checkout, so a build in
#   another worktree can never change what this one runs. Each image is
#   labelled org.lem.harness=<suite> and org.lem.checkout=<checkout path>; a
#   rebuild replaces the checkout's images (the previous ones are left
#   dangling, and the scripts remove the dangling images carrying the harness
#   label, and only those). Layers are shared between checkouts (one image
#   store, one builder cache), so another checkout's images cost only the
#   layers that differ. No per-run tags.
# - on a GitHub Actions runner, the daemon's own builder (the docker driver)
#   instead, below.
# ---------------------------------------------------------------------------

# A runner keeps no build cache past its job, so Lem's builder would only
# cost it: every image built in its container is exported and loaded into
# the daemon (25-40 s a job), for a cache thrown away minutes later. The
# daemon's own builder writes straight into its image store. Only where
# LEM_BUILDER is not set, and not for a release's assets (LEM_BUILDER_OWN=1,
# scripts/release-build.sh and release-publish.sh): those must come from the
# same BuildKit on CI as on the maintainer's machine.
LEM_BUILDER_DAEMON=0
if [ -z "${LEM_BUILDER:-}" ] && [ "${GITHUB_ACTIONS:-}" = true ] && [ "${LEM_BUILDER_OWN:-}" != 1 ]; then
  LEM_BUILDER=default
  LEM_BUILDER_DAEMON=1
fi
LEM_BUILDER="${LEM_BUILDER:-lem}"
LEM_BUILD_CACHE_MAX="${LEM_BUILD_CACHE_MAX:-12884901888}" # 12 GiB
LEM_LABEL=org.lem.harness
LEM_CHECKOUT_LABEL=org.lem.checkout

# The checkout the script runs from, and its id: the first 8 hex digits of
# the SHA-256 of its absolute path. Stable for a checkout, so a rebuild
# replaces its images instead of adding to them; different for every
# worktree and clone: `git rev-parse --show-toplevel` is the worktree's own
# directory, never the main checkout's or the common git directory
# (harness-test.sh section 22). Images of a checkout that no longer exists
# are found by their org.lem.checkout label (scripts/e2e-clean.sh --stale).
LEM_CHECKOUT="${REPO_ROOT:-$(git rev-parse --show-toplevel)}"
LEM_CHECKOUT_ID="$(printf '%s' "$LEM_CHECKOUT" | sha256sum | cut -c1-8)"
export LEM_CHECKOUT LEM_CHECKOUT_ID

# lem_image_ids prints "<ref> <image ID>" for each image reference given
# ("-" for one that does not exist): the record lem_check_images checks.
lem_image_ids() {
  local r
  for r in "$@"; do
    printf '%s %s\n' "$r" "$(docker image inspect --format '{{.Id}}' "$r" 2>/dev/null || echo -)"
  done
}

# lem_check_images RECORD PROJECT fails, saying what moved, unless every
# reference in RECORD (lem_image_ids's lines) still names the image ID
# recorded after this run's build, and every container of compose project
# PROJECT runs, by ID, the image recorded for the reference it was made
# from. Run before every `docker compose up` and `run`: compose recreates
# containers whose image ID changed behind their tag, so a moved tag would
# otherwise silently replace the topology with other code.
lem_check_images() {
  local record="$1" project="$2" ref id now ids c name cref cid want bad=0
  while read -r ref id; do
    [ -n "$ref" ] || continue
    now="$(docker image inspect --format '{{.Id}}' "$ref" 2>/dev/null || echo -)"
    if [ "$id" = - ]; then
      echo "lem: image $ref was not built by this run" >&2
      bad=1
    elif [ "$now" != "$id" ]; then
      echo "lem: IMAGE MOVED: $ref is now $now, not $id as this run built it" >&2
      bad=1
    fi
  done <<<"$record"
  # A failed listing fails the check: it must not pass for lack of containers.
  ids="$(docker ps -aq --filter "label=com.docker.compose.project=$project")" ||
    { echo "lem: docker ps failed; cannot check the containers of $project" >&2; return 1; }
  for c in $ids; do
    if ! read -r name cref cid < <(docker inspect --format '{{.Name}} {{.Config.Image}} {{.Image}}' "$c" 2>/dev/null); then
      echo "lem: cannot inspect container $c of $project" >&2
      bad=1
      continue
    fi
    want="$(awk -v r="$cref" '$1 == r {print $2}' <<<"$record")"
    if [ "$cid" != "$want" ]; then
      echo "lem: IMAGE MOVED: container ${name#/} runs $cref as $cid, not ${want:-an image this run built}" >&2
      bad=1
    fi
  done
  return "$bad"
}

# lem_used_subnets prints the subnets of every Docker network, one a line.
# Networks are inspected one at a time: one removed since the listing (other
# runs tear theirs down) is skipped, once a fresh listing confirms it gone.
# A listing that fails, or an inspect that fails for a network still
# listed, fails it: a missed subnet could be picked again.
lem_used_subnets() {
  local nets n s left out=""
  nets="$(docker network ls -q --no-trunc)" || { echo "lem: docker network ls failed" >&2; return 1; }
  for n in $nets; do
    if s="$(docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$n" 2>/dev/null)"; then
      out="$out $s"
      continue
    fi
    left="$(docker network ls -q --no-trunc --filter "id=$n")" ||
      { echo "lem: docker network ls failed" >&2; return 1; }
    if [ -n "$left" ]; then
      echo "lem: docker network inspect $n failed, and it still exists" >&2
      return 1
    fi
  done
  tr ' ' '\n' <<<"$out" | grep . || true
}

# Subnets. An e2e topology (and the bundle test's) takes a /24 under
# 172.30.0.0/16 that no Docker network uses. A /24 picked is used only once
# compose makes its network, minutes later (after the build), so runs that
# pick in that window, in this checkout or another, could pick the same one.
# So the pick is made under a lock for the whole host and recorded as a
# reservation in LEM_SUBNET_DIR (a file named for the /24, holding the pid of
# the script that picked it, $$), which other picks skip while that process
# lives; one whose process is gone is dropped. 172.30.232.0/24 is the
# runtime suite's (web/tests-runtime/compose.yaml), outside the range.
LEM_SUBNET_DIR="${LEM_SUBNET_DIR:-/tmp/lem-subnets-$(id -u)}"

# lem_pick_subnet WHAT [PREFIX...] prints 172.30.N, for a /24 no Docker
# network uses, no live run has reserved and no PREFIX names (the ones this
# run picked already), and reserves it for this script ($$). WHAT names the
# caller in its errors. Fails if none is free or Docker cannot say.
lem_pick_subnet() (
  what="$1"
  shift
  d="$LEM_SUBNET_DIR"
  command -v flock >/dev/null 2>&1 || { echo "$what: flock not found (util-linux)" >&2; exit 1; }
  [ -e "$d" ] || mkdir -m 700 -- "$d" 2>/dev/null || [ -d "$d" ] ||
    { echo "$what: cannot make $d" >&2; exit 1; }
  # Another user's directory (or a link) is refused, never written into.
  if [ -L "$d" ] || [ ! -d "$d" ] || [ ! -O "$d" ]; then
    echo "$what: $d is not a directory of this user's; refusing it (LEM_SUBNET_DIR names another)" >&2
    exit 1
  fi
  exec 8>"$d/.lock" || { echo "$what: cannot open $d/.lock" >&2; exit 1; }
  flock --timeout 120 8 || { echo "$what: $d/.lock held for 120 s; giving up" >&2; exit 1; }
  used="$(lem_used_subnets)" || exit 1
  for f in "$d"/172.30.*; do
    [ -f "$f" ] || continue
    pid="$(cat -- "$f" 2>/dev/null)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      used="$used"$'\n'"${f##*/}.0/24"
    else
      rm -f -- "$f"
    fi
  done
  for i in "$@"; do used="$used"$'\n'"$i.0/24"; done
  if grep -q '^172\.30\.0\.0/16$\|^172\.16\.0\.0/12$' <<<"$used"; then
    echo "$what: a Docker network holds all of 172.30.0.0/16; no /24 under it is free" >&2
    exit 1
  fi
  # Every /24 from 30 to 229, from a random start.
  start=$((RANDOM % 200))
  for i in $(seq 0 199); do
    n=$(((start + i) % 200 + 30))
    grep -q "^172\.30\.$n\." <<<"$used" && continue
    echo "$$" >"$d/172.30.$n" || { echo "$what: cannot reserve 172.30.$n.0/24 in $d" >&2; exit 1; }
    echo "172.30.$n"
    exit 0
  done
  echo "$what: no free 172.30.x.0/24" >&2
  exit 1
)

# lem_take_lock FILE WAIT WHAT takes an exclusive flock on FILE (fd 9), held
# until the shell exits, waiting at most WAIT seconds for WHAT (another run)
# to release it; fails, saying so, after that.
lem_take_lock() {
  local file="$1" wait="$2" what="$3"
  command -v flock >/dev/null 2>&1 || { echo "lem: flock not found (util-linux)" >&2; return 1; }
  exec 9>"$file" || { echo "lem: cannot open the lock $file" >&2; return 1; }
  flock --nonblock 9 && return 0
  echo "==> waiting for $what (lock $file, up to $wait s)"
  flock --timeout "$wait" 9 ||
    { echo "lem: $what has held $file for $wait s; giving up (a hung run?)" >&2; return 1; }
}

# lem_foreign_running PROJECT DIR succeeds if a running container of compose
# project PROJECT was made from a compose directory other than DIR (another
# checkout's run), or if Docker cannot say: it fails closed.
lem_foreign_running() {
  local dirs others
  # Each line "d:<compose directory>", so a container without one is a line.
  dirs="$(docker ps --filter "label=com.docker.compose.project=$1" \
    --format 'd:{{.Label "com.docker.compose.project.working_dir"}}')" ||
    { echo "lem: docker ps failed; treating $1 as in use" >&2; return 0; }
  [ -n "$dirs" ] || return 1
  # No pipeline into grep -q: its early exit (SIGPIPE upstream, under
  # pipefail) would read as "none running". A container without a compose
  # directory counts as another checkout's.
  others="$(grep -cvxF -- "d:$2" <<<"$dirs" || true)"
  [ "$others" != 0 ]
}

# lem_compose_build COMPOSE-COMMAND... builds what `<compose> build` would
# (compose's own bake definition, from `build --print`) on Lem's builder,
# and prints "<tag> <image ID>" for every tag, the IDs taken from the
# build's own metadata, not from the tags afterwards. Fails if a tag no
# longer names the ID its build produced (another build of this checkout
# moved it already) or if the build fails. LEM_BAKE_PROGRESS: bake's
# --progress (default auto).
lem_compose_build() {
  local def meta rc=0 rows tag id now
  def="$(mktemp)"
  meta="$(mktemp)"
  if ! "$@" build --print >"$def"; then
    echo "lem: $* build --print failed" >&2
    rm -f "$def" "$meta"
    return 1
  fi
  if ! docker buildx bake --builder "$LEM_BUILDER" --progress "${LEM_BAKE_PROGRESS:-auto}" \
    --file "$def" --metadata-file "$meta" >&2; then
    rm -f "$def" "$meta"
    return 1
  fi
  # One row per target: "<tag,tag...> <config digest> <manifest digest>".
  rows="$(awk '
    /^  "[^"]+": \{/ { if (t != "") print t, c, m; t = "-"; c = "-"; m = "-" }
    /^    "image.name": "/ { t = $0; sub(/^[^:]*: "/, "", t); sub(/",?$/, "", t) }
    /^    "containerimage.config.digest": "/ { c = $0; sub(/^[^:]*: "/, "", c); sub(/",?$/, "", c) }
    /^    "containerimage.digest": "/ { m = $0; sub(/^[^:]*: "/, "", m); sub(/",?$/, "", m) }
    END { if (t != "") print t, c, m }' "$meta")"
  rm -f "$def" "$meta"
  [ -n "$rows" ] || { echo "lem: the build left no metadata" >&2; return 1; }
  while read -r tag c m; do
    # The image store's ID is the config digest (overlay2) or the manifest
    # digest (containerd store): whichever names an image.
    if docker image inspect "$c" >/dev/null 2>&1; then id="$c"
    elif docker image inspect "$m" >/dev/null 2>&1; then id="$m"
    else echo "lem: the image built as $tag ($c) is not in the image store" >&2; rc=1; continue
    fi
    for tag in ${tag//,/ }; do
      # The metadata names images in full (docker.io/lem-e2e/x:t); compose
      # and the record use the short form.
      case "$tag" in
        docker.io/library/*) tag="${tag#docker.io/library/}" ;;
        docker.io/*) tag="${tag#docker.io/}" ;;
      esac
      now="$(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null || echo -)"
      if [ "$now" != "$id" ]; then
        echo "lem: IMAGE MOVED: $tag is $now right after this build made it $id (another build of this checkout?)" >&2
        rc=1
      fi
      printf '%s %s\n' "$tag" "$id"
    done
  done <<<"$rows"
  return "$rc"
}

# lem_checkout_footprint prints one line: the images of this checkout (label
# org.lem.checkout=<its path>), their nominal size, and how to remove them.
lem_checkout_footprint() {
  local ids size
  ids="$(docker image ls --filter "label=$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --format '{{.ID}}' 2>/dev/null | sort -u)" || return 0
  size="$(xargs -r docker image inspect --format '{{.Size}}' <<<"$ids" 2>/dev/null | awk '{s+=$1} END {printf "%.2f", s/1e9}')"
  echo "==> this checkout's images: $(grep -c . <<<"$ids") ($size GB nominal, shared layers counted in each); remove them with: scripts/e2e-clean.sh --mine --yes"
}

# lem_retried_record_ok COPIED DIR LOG: with LEM_RETRIED_PASS=report (the
# merge queue, main's push runs) a test that passed only on its retry does
# not fail the run, so its record (retry-reporter.ts's retried.json) is all
# that names it. Fails unless the runner's results were copied out (COPIED,
# docker cp's status, is 0) and DIR/retried.json holds a row for each
# `PASSED ONLY ON RETRY:` line of the runner's output LOG. Strict, it
# always succeeds: the run already fails for such a test.
lem_retried_record_ok() {
  [ "${LEM_RETRIED_PASS:-}" = report ] || return 0
  local copied="$1" dir="$2" log="$3" n m j
  if [ "$copied" != 0 ]; then
    echo "lem: the runner's results were not copied out: a pass only on retry would go unrecorded" >&2
    return 1
  fi
  n="$(grep -c '^PASSED ONLY ON RETRY:' "$log" 2>/dev/null)" || n=0
  [ "$n" -gt 0 ] || return 0
  j="$dir/retried.json"
  m=-1
  if [ -s "$j" ] && [ "$(head -c 1 "$j")" = '[' ] && [ "$(tr -d ' \n' <"$j" | tail -c 1)" = ']' ]; then
    m="$(grep -o '"passed_on_retry"' "$j" | wc -l)"
  fi
  if [ "$m" != "$n" ]; then
    echo "lem: $n test(s) passed only on retry, and $j does not record them" >&2
    return 1
  fi
}

# lem_checkout_gone PATH succeeds only on positive evidence that the checkout
# at PATH no longer exists: PATH is absolute, and either its parent is a
# searchable directory in which PATH does not exist, or PATH is a
# searchable directory without .git. Exit 1: it exists; 2: cannot tell
# (parent missing or unsearchable, PATH unsearchable, relative).
lem_checkout_gone() {
  local p="$1" parent
  case "$p" in /?*) ;; *) return 2 ;; esac
  p="${p%/}"
  parent="$(dirname -- "$p")"
  if [ -d "$parent" ] && [ -x "$parent" ] && [ ! -e "$p" ] && [ ! -L "$p" ]; then
    return 0
  fi
  if [ -d "$p" ] && [ -x "$p" ]; then
    [ -e "$p/.git" ] && return 1
    return 0
  fi
  return 2
}

# ---------------------------------------------------------------------------
# Output directories. The scripts delete their output directory before a run
# (E2E_OUT, RT_OUT may point anywhere), so:
#   - the path, resolved (symlinks too), must be strictly inside this checkout
#     or a temporary directory (/tmp, $TMPDIR, $RUNNER_TEMP), and must not
#     be the checkout, $HOME, or a parent of either;
#   - a directory is deleted only if it carries the marker LEM_OUT_MARKER,
#     which these functions write into the output directory itself (never
#     into parents they create); an unmarked directory is refused, never
#     deleted (an empty one is adopted; the scripts' own default directory,
#     if unmarked, is moved aside instead, see lem_fresh_out). Deletion
#     stays on one file system.
# ---------------------------------------------------------------------------
LEM_OUT_MARKER=.lem-harness-out

# lem_out_check PATH prints PATH resolved, or fails saying why it is refused.
lem_out_check() {
  local p r root ok=0 home checkout
  p="$1"
  [ -n "$p" ] || { echo "lem: empty output directory" >&2; return 1; }
  r="$(realpath -m -- "$p")" || { echo "lem: cannot resolve output directory $p" >&2; return 1; }
  checkout="$(realpath -m -- "$LEM_CHECKOUT")"
  home="$(realpath -m -- "${HOME:-/}")"
  for root in "$checkout" /tmp "${TMPDIR:-}" "${RUNNER_TEMP:-}"; do
    [ -n "$root" ] || continue
    root="$(realpath -m -- "$root")"
    [ "$root" = / ] && continue
    case "$r" in "$root"/?*) ok=1 ;; esac
  done
  if [ "$ok" = 0 ]; then
    echo "lem: refusing output directory $p ($r): not inside this checkout or a temporary directory" >&2
    return 1
  fi
  # The only check that stops a marked directory being emptied when it is
  # the checkout, HOME, or holds either (harness-test.sh's cases).
  for root in "$checkout" "$home"; do
    if [ "$r" = "$root" ]; then
      echo "lem: refusing output directory $p ($r): it is $root" >&2
      return 1
    fi
    case "$root" in "$r"/*)
      echo "lem: refusing output directory $p ($r): it holds $root" >&2
      return 1 ;;
    esac
  done
  printf '%s\n' "$r"
}

# lem_out_dir PATH makes PATH (checked as above) exist and prints it
# resolved. Deletes nothing. Only PATH itself is marked: parents it creates
# stay unmarked, so they are never emptied later with whatever has been put
# in them since (an empty one may still be adopted).
lem_out_dir() {
  local r
  r="$(lem_out_check "$1")" || return 1
  if [ ! -e "$r" ] && [ ! -L "$r" ]; then
    mkdir -p -- "$r" || { echo "lem: cannot create $r" >&2; return 1; }
  fi
  if [ ! -d "$r" ] || [ -L "$r" ]; then
    echo "lem: refusing output directory $r: not a directory" >&2
    return 1
  fi
  if [ ! -e "$r/$LEM_OUT_MARKER" ]; then
    local entries
    entries="$(ls -A -- "$r")" || { echo "lem: refusing output directory $r: cannot list it" >&2; return 1; }
    if [ -z "$entries" ]; then
      : >"$r/$LEM_OUT_MARKER" || return 1
    else
      echo "lem: refusing output directory $r: it exists, is not empty and has no $LEM_OUT_MARKER (not made by these scripts). Remove it yourself, or choose another." >&2
      return 1
    fi
  fi
  printf '%s\n' "$r"
}

# lem_fresh_out PATH [DEFAULT] empties PATH for a run: checked as above,
# deleted only if it carries the marker, then made again (marked). Prints it
# resolved. DEFAULT is the script's default output directory (gitignored,
# inside the checkout): if PATH is that directory and it exists unmarked and
# not empty (an older harness's output), it is renamed to
# <PATH>.old-<timestamp> beside it, never deleted, and the run goes on. Any
# other unmarked directory is refused.
lem_fresh_out() {
  local r entries old
  r="$(lem_out_check "$1")" || return 1
  if [ -n "${2:-}" ] && [ "$r" = "$(realpath -m -- "$2")" ] && [ -d "$r" ] && [ ! -L "$r" ] &&
    [ ! -e "$r/$LEM_OUT_MARKER" ]; then
    entries="$(ls -A -- "$r")" || { echo "lem: refusing output directory $r: cannot list it" >&2; return 1; }
    if [ -n "$entries" ]; then
      old="$r.old-$(date +%Y%m%d-%H%M%S)"
      [ ! -e "$old" ] || old="$old-$$"
      mv -- "$r" "$old" || { echo "lem: cannot move $r aside" >&2; return 1; }
      echo "==> $r held an older run's output (no $LEM_OUT_MARKER): moved to $old, not deleted" >&2
    fi
  fi
  r="$(lem_out_dir "$r")" || return 1
  [ -f "$r/$LEM_OUT_MARKER" ] || { echo "lem: $r lost its marker" >&2; return 1; }
  # --one-file-system: never across into another mount below it.
  rm -rf --one-file-system -- "$r" || return 1
  lem_out_dir "$r"
}

# lem_builder creates Lem's builder if it does not exist yet.
# The mark a builder created here carries (an environment variable of its
# BuildKit container): LEM_BUILDER comes from the environment, so nothing
# prunes or removes a builder without it.
LEM_BUILDER_MARK=LEM_HARNESS_BUILDER=1

# lem_builder_is_ours succeeds if $1 (default LEM_BUILDER) is a
# docker-container builder these scripts created.
lem_builder_is_ours() {
  local name="${1:-$LEM_BUILDER}"
  [ "$(docker buildx inspect "$name" 2>/dev/null | awk '/^Driver:/ {print $2; exit}')" = docker-container ] || return 1
  docker inspect "buildx_buildkit_${name}0" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null |
    grep -qx "$LEM_BUILDER_MARK"
}

# lem_builder creates Lem's builder if it does not exist yet, and refuses a
# builder of that name that is not Lem's.
lem_builder() {
  if [ "$LEM_BUILDER_DAEMON" = 1 ]; then
    [ "$(docker buildx inspect "$LEM_BUILDER" 2>/dev/null | awk '/^Driver:/ {print $2; exit}')" = docker ] && return 0
    echo "lem: builder $LEM_BUILDER is not the daemon's own (driver docker); set LEM_BUILDER to build on another" >&2
    return 1
  fi
  if docker buildx inspect "$LEM_BUILDER" >/dev/null 2>&1; then
    lem_builder_is_ours && return 0
    echo "lem: builder $LEM_BUILDER exists and is not one these scripts created; set LEM_BUILDER to another name" >&2
    return 1
  fi
  local conf
  conf="$(mktemp)"
  cat >"$conf" <<EOF
[worker.oci]
  gc = true
  [[worker.oci.gcpolicy]]
    all = true
    keepBytes = $LEM_BUILD_CACHE_MAX
EOF
  docker buildx create --name "$LEM_BUILDER" --driver docker-container \
    --driver-opt "env.$LEM_BUILDER_MARK" --buildkitd-config "$conf" --bootstrap >/dev/null
  local rc=$?
  rm -f "$conf"
  return "$rc"
}

# lem_after_build removes the dangling images a rebuild left (Lem's label
# only) and prunes Lem's builder to its bound.
lem_after_build() {
  docker image prune --force --filter "label=$LEM_LABEL" >/dev/null 2>&1 || true
  lem_builder_is_ours || return 0
  docker buildx prune --builder "$LEM_BUILDER" --force --max-used-space "$LEM_BUILD_CACHE_MAX" >/dev/null 2>&1 ||
    docker buildx prune --builder "$LEM_BUILDER" --force --keep-storage "$LEM_BUILD_CACHE_MAX" >/dev/null 2>&1 || true
}

# lem_footprint prints the disk Lem's images and its builder's cache take.
lem_footprint() {
  local images cache
  images="$(docker image ls --filter "label=$LEM_LABEL" --format '{{.ID}}' | sort -u |
    xargs -r docker image inspect --format '{{.Size}}' | awk '{s+=$1} END {printf "%.2f", s/1e9}')"
  cache="$(docker buildx du --builder "$LEM_BUILDER" 2>/dev/null | awk '/^Total:/ {print $2}')"
  echo "lem images: ${images:-0} GB (sum of image sizes, shared base layers counted in each); builder $LEM_BUILDER cache: ${cache:-0}"
}

# lem_teardown_project removes everything Docker holds for compose project
# $1, by its label, so it works whatever state the run (or the compose
# file's interpolation) is in: compose's own down by project name, then
# whatever still carries the label. Fails if anything is left.
lem_teardown_project() {
  local p="$1" label="label=com.docker.compose.project=$1" c v n left
  docker compose --project-name "$p" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  # Each listing is by this project's exact label; one that fails is a
  # failed teardown, never "nothing left".
  c="$(docker ps -aq --filter "$label")" && v="$(docker volume ls -q --filter "$label")" &&
    n="$(docker network ls -q --filter "$label")" ||
    { echo "lem: docker listing failed while tearing down $p" >&2; return 1; }
  xargs -r docker rm -f <<<"$c" >/dev/null 2>&1
  xargs -r docker volume rm -f <<<"$v" >/dev/null 2>&1
  xargs -r docker network rm <<<"$n" >/dev/null 2>&1
  c="$(docker ps -aq --filter "$label")" && v="$(docker volume ls -q --filter "$label")" &&
    n="$(docker network ls -q --filter "$label")" ||
    { echo "lem: docker listing failed while checking the teardown of $p" >&2; return 1; }
  left="$(printf '%s\n%s\n%s\n' "$c" "$v" "$n" | grep -c . || true)"
  if [ "$left" != 0 ]; then
    echo "lem: $left containers, volumes or networks of $p are left" >&2
    return 1
  fi
}
