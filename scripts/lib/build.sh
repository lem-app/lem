# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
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

# Subnets. An e2e or runtime topology (and the bundle test's) takes a /24 under
# 172.30.0.0/16 that no Docker network uses. A /24 picked is used only once
# compose makes its network, minutes later (after the build), so runs that
# pick in that window, in this checkout or another, could pick the same one.
# So the pick is made under a lock for the whole host and recorded as a
# reservation in LEM_SUBNET_DIR (a file named for the /24, holding the pid of
# the script that picked it, $$), which other picks skip while that process
# lives; one whose process is gone is dropped. The runtime suite's
# topologies (scripts/runtime-e2e.sh) pick theirs here too.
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
  local -a deps=()
  mapfile -t deps < <(lem_deps_bake_sets "$def")
  if ! docker buildx bake --builder "$LEM_BUILDER" --progress "${LEM_BAKE_PROGRESS:-auto}" \
    --file "$def" --metadata-file "$meta" "${deps[@]}" >&2; then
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

# ---------------------------------------------------------------------------
# Dependency images. On a GitHub Actions runner (the daemon's builder, never
# a release build) each stage of LEM_DEPS_SPECS comes prebuilt: main's
# publish-main.yml pushes it to LEM_DEPS_REPO as deps-<lem_deps_hash> and
# signs it keyless. A job uses one only by the digest whose signature names
# that workflow on main of this repository; otherwise it builds the stage.
# ---------------------------------------------------------------------------
LEM_DEPS_REPO=ghcr.io/lem-app/lem-ci-deps
LEM_DEPS_IDENTITY=https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main
# "<Dockerfile> <stage> [ARG=value...]", the build arguments as the job passes them.
LEM_DEPS_SPECS='docker/go.Dockerfile go-deps TMUX=
docker/go.Dockerfile go-deps TMUX=3.8a
docker/go.Dockerfile go-deps TMUX=3.2a
web/tests-runtime/images/Dockerfile go-deps
web/tests-runtime/images/Dockerfile dash-deps
web/tests-runtime/images/Dockerfile playwright-deps
e2e/images/Dockerfile go-deps
e2e/images/Dockerfile dash-deps
e2e/images/Dockerfile playwright-deps'

# lem_deps_stage FILE STAGE prints stage STAGE of Dockerfile FILE, one
# instruction a line: comments and blank lines dropped, continuations joined.
lem_deps_stage() {
  awk -v want="$2" '
    /^[ \t]*#/ { next }
    /^[ \t]*$/ { next }
    {
      s = $0; sub(/^[ \t]+/, "", s); sub(/[ \t\r]+$/, "", s)
      if (s ~ /\\$/) { sub(/[ \t]*\\$/, "", s); buf = buf (buf == "" ? "" : " ") s; next }
      s = buf (buf == "" ? "" : " ") s; buf = ""
      if (toupper(s) ~ /^FROM[ \t]/) { n = split(s, w, /[ \t]+/); on = (n >= 4 && toupper(w[n - 1]) == "AS" && w[n] == want) }
      if (on) print s
    }' "$1"
}

# lem_deps_hash FILE STAGE [ARG=value...] prints the SHA-256 of everything
# stage STAGE of FILE (relative to the checkout) is built from: its text and
# that of the stages it uses, the build arguments, and each file it copies.
# Fails, saying why, unless every image it starts from or copies from is
# pinned by digest, it copies regular files only, and has no ADD or mount.
lem_deps_hash() {
  local file="$1" stage="$2" root="$LEM_CHECKOUT" stages todo seen=" " s text line img src i all given=" " a ign
  shift 2
  local -a w
  [ -f "$root/$file" ] || { echo "lem: deps: no $file" >&2; return 1; }
  for a in "$@"; do given="$given${a%%=*} "; done
  stages=" $(awk 'toupper($1) == "FROM" && toupper($(NF - 1)) == "AS" {printf "%s ", $NF}' "$root/$file")"
  # The .dockerignore BuildKit reads: the Dockerfile's own, else the context's.
  ign="$root/$file.dockerignore"
  [ -f "$ign" ] || ign="$root/.dockerignore"
  all="lem-deps 1"$'\n'"platform $(lem_deps_platform)"$'\n'"args $*"$'\n'
  all="${all}dockerignore $([ -f "$ign" ] && sha256sum <"$ign" | cut -c1-64)"$'\n'
  todo="$stage"
  while [ -n "$todo" ]; do
    s="${todo%% *}"
    todo="${todo#"$s"}"
    todo="${todo# }"
    case "$seen" in *" $s "*) continue ;; esac
    seen="$seen$s "
    text="$(lem_deps_stage "$root/$file" "$s")"
    [ -n "$text" ] || { echo "lem: deps: $file has no stage $s" >&2; return 1; }
    all="$all$text"$'\n'
    while IFS= read -r line; do
      read -ra w <<<"$line"
      img=
      case "${w[0]^^}" in
        FROM) img="${w[1]}" ;;
        COPY)
          if [[ "${w[1]}" == --from=* ]]; then
            img="${w[1]#--from=}"
          else
            for ((i = 1; i < ${#w[@]} - 1; i++)); do
              src="${w[i]}"
              case "$src" in --chown=* | --chmod=* | --link) continue ;; esac
              if [[ "$src" == -* || "$src" == *[][*?\"\$]* || "$src" == /* || "$src" == *..* ]] ||
                [ ! -f "$root/$src" ] || [ -L "$root/$src" ]; then
                echo "lem: deps: $file stage $s copies $src: only named regular files" >&2
                return 1
              fi
              all="${all}file $src $(sha256sum <"$root/$src" | cut -c1-64)"$'\n'
            done
          fi ;;
        ARG)
          for ((i = 1; i < ${#w[@]}; i++)); do
            [[ "$given" == *" ${w[i]%%=*} "* ]] ||
              { echo "lem: deps: $file stage $s: ARG ${w[i]%%=*} is not among the given values" >&2; return 1; }
          done ;;
        ADD | ONBUILD) echo "lem: deps: $file stage $s: no ${w[0]}" >&2; return 1 ;;
        RUN) [[ "$line" != *--mount* ]] || { echo "lem: deps: $file stage $s: no RUN --mount" >&2; return 1; } ;;
      esac
      [ -n "$img" ] || continue
      if [[ "$stages" == *" $img "* ]]; then
        todo="${todo:+$todo }$img"
      elif ! [[ "$img" =~ ^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$ ]]; then
        echo "lem: deps: $file stage $s uses $img: not pinned by digest" >&2
        return 1
      fi
    done <<<"$text"
  done
  printf '%s' "$all" | sha256sum | cut -c1-64
}

# lem_deps_platform prints the platform this machine builds for.
lem_deps_platform() {
  local m
  m="$(uname -m)"
  case "$m" in x86_64) m=amd64 ;; aarch64) m=arm64 ;; esac
  printf 'linux/%s\n' "$m"
}

# lem_deps_digest REF prints the digest the registry gives for REF.
lem_deps_digest() {
  local d
  d="$(docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' 2>/dev/null | jq -r .digest 2>/dev/null)" &&
    [[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] && printf '%s\n' "$d"
}

# lem_deps_verify COSIGN DIGEST HASH succeeds only if LEM_DEPS_REPO@DIGEST
# is signed for HASH by publish-main.yml on a push to main of this repository.
lem_deps_verify() {
  "$1" verify \
    --certificate-identity "$LEM_DEPS_IDENTITY" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-github-workflow-repository lem-app/lem \
    --certificate-github-workflow-ref refs/heads/main \
    --certificate-github-workflow-trigger push \
    -a "lem-deps-hash=$3" \
    "$LEM_DEPS_REPO@$2" >/dev/null 2>&1
}

# lem_deps_enforces COSIGN DIGEST succeeds only if COSIGN refuses DIGEST
# for a hash it was not signed for: a cosign that ignored -a would let any
# digest main signed stand for any hash.
LEM_DEPS_NOHASH=0000000000000000000000000000000000000000000000000000000000000000
lem_deps_enforces() {
  ! lem_deps_verify "$1" "$2" "$LEM_DEPS_NOHASH"
}

# lem_deps_cosign prints the path of deploy/pins.env's cosign, downloaded
# once a job and checked against the pinned SHA-256 at every use.
lem_deps_cosign() {
  local pins="$LEM_CHECKOUT/deploy/pins.env" v sum bin
  v="$(sed -n 's/^COSIGN_VERSION=\(v[0-9][0-9.]*\)$/\1/p' "$pins" 2>/dev/null)"
  sum="$(sed -n 's/^COSIGN_LINUX_AMD64_SHA256=\([0-9a-f]\{64\}\)$/\1/p' "$pins" 2>/dev/null)"
  [ -n "$v" ] && [ -n "$sum" ] && [ -n "${RUNNER_TEMP:-}" ] || return 1
  bin="$RUNNER_TEMP/lem-cosign-$v"
  if ! echo "$sum  $bin" | sha256sum -c - >/dev/null 2>&1; then
    rm -f "$bin"
    curl -fsSL --retry 3 -o "$bin" "https://github.com/sigstore/cosign/releases/download/$v/cosign-linux-amd64" &&
      echo "$sum  $bin" | sha256sum -c - >/dev/null 2>&1 || { rm -f "$bin"; return 1; }
    chmod 0755 "$bin"
  fi
  printf '%s\n' "$bin"
}

# lem_deps_image FILE STAGE [ARG=value...] prints LEM_DEPS_REPO@DIGEST for
# the stage's published image, pulled by that digest after its signature is
# verified, or fails (the job builds the stage itself). Only on a runner
# with the daemon's builder: never on a developer's machine or for a release.
lem_deps_image() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "$LEM_BUILDER_DAEMON" = 1 ] && [ "${LEM_BUILDER_OWN:-}" != 1 ] || return 1
  local h digest cosign
  h="$(lem_deps_hash "$@")" || return 1
  digest="$(lem_deps_digest "$LEM_DEPS_REPO:deps-$h")" || { echo "==> deps: $1 $2: none published; building it" >&2; return 1; }
  cosign="$(lem_deps_cosign)" || { echo "==> deps: no verified cosign; building $1 $2" >&2; return 1; }
  lem_deps_verify "$cosign" "$digest" "$h" || { echo "==> deps: $LEM_DEPS_REPO@$digest is not signed by main; building $1 $2" >&2; return 1; }
  # Once a job: this cosign must refuse a hash the signature does not carry.
  if [ ! -e "$RUNNER_TEMP/lem-deps-enforced" ]; then
    lem_deps_enforces "$cosign" "$digest" || { echo "==> deps: cosign ignores the signed hash; building $1 $2" >&2; return 1; }
    : >"$RUNNER_TEMP/lem-deps-enforced"
  fi
  docker pull -q "$LEM_DEPS_REPO@$digest" >/dev/null 2>&1 || { echo "==> deps: pull failed; building $1 $2" >&2; return 1; }
  echo "==> deps: $1 $2 from $LEM_DEPS_REPO@$digest" >&2
  printf '%s@%s\n' "$LEM_DEPS_REPO" "$digest"
}

# lem_deps_contexts FILE [ARG=value...] prints `docker buildx build`
# arguments, one a line, that put each published dependency stage of FILE
# built with exactly these arguments in place of building it.
lem_deps_contexts() {
  local file="$1" f stage args ref
  shift
  while read -r f stage args; do
    [ "$f" = "$file" ] && [ "$args" = "$*" ] || continue
    # shellcheck disable=SC2086
    ref="$(lem_deps_image "$f" "$stage" $args)" || continue
    printf '%s\n' --build-context "$stage=docker-image://$ref"
  done <<<"$LEM_DEPS_SPECS"
}

# lem_deps_bake_sets DEF prints the `docker buildx bake --set` arguments
# that do the same for every target of the bake definition DEF.
lem_deps_bake_sets() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "$LEM_BUILDER_DAEMON" = 1 ] && [ "${LEM_BUILDER_OWN:-}" != 1 ] || return 0
  local t ctx df f c
  jq -r '.target // {} | to_entries[] | "\(.key)\t\(.value.context // ".")\t\(.value.dockerfile // "Dockerfile")"' "$1" 2>/dev/null |
    while IFS=$'\t' read -r t ctx df; do
      case "$df" in /*) f="$df" ;; *) f="$ctx/$df" ;; esac
      # Built from another context, the stages' files would be other files.
      [ "$(realpath -m -- "$ctx")" = "$(realpath -m -- "$LEM_CHECKOUT")" ] || continue
      f="$(realpath -m -- "$f")"
      f="${f#"$(realpath -m -- "$LEM_CHECKOUT")/"}"
      printf '%s %s\n' "$f" "$t"
    done | sort | while read -r f t; do
      # One verification a Dockerfile, for all its targets.
      if [ "$f" != "${last:-}" ]; then
        mapfile -t c < <(lem_deps_contexts "$f")
        last="$f"
      fi
      for ((i = 1; i < ${#c[@]}; i += 2)); do
        printf '%s\n' --set "$t.contexts.${c[i]%%=*}=${c[i]#*=}"
      done
    done
}

# lem_deps_publish (publish-main.yml only) builds, pushes and signs, with
# COSIGN, each image of LEM_DEPS_SPECS that is not published and signed yet.
lem_deps_publish() {
  local f stage args h ref digest seen=" " a out v
  local -a ba
  while read -r f stage args; do
    # shellcheck disable=SC2086
    h="$(lem_deps_hash "$f" "$stage" $args)" || return 1
    case "$seen" in *" $h "*) continue ;; esac
    seen="$seen$h "
    ref="$LEM_DEPS_REPO:deps-$h"
    if digest="$(lem_deps_digest "$ref")" && lem_deps_verify "$COSIGN" "$digest" "$h"; then
      lem_deps_enforces "$COSIGN" "$digest" ||
        { echo "lem: deps: cosign accepts $LEM_DEPS_REPO@$digest for any hash; refusing to publish" >&2; return 1; }
      echo "==> $f $stage ($args): $ref published and signed"
      continue
    fi
    ba=()
    for a in $args; do ba+=(--build-arg "$a"); done
    # BuildKit resolves every FROM, whatever the target: a global ARG with no
    # default (e2e's COTURN_IMAGE) gets deploy/pins.env's value, else scratch.
    # The hash refuses it in the stages built, so it cannot change them.
    for a in $(awk 'toupper($1) == "FROM" {exit} toupper($1) == "ARG" && $2 !~ /=/ {print $2}' "$LEM_CHECKOUT/$f"); do
      [[ " $args " == *" $a="* ]] && continue
      v="$(sed -n "s/^$a=//p" "$LEM_CHECKOUT/deploy/pins.env" 2>/dev/null | tail -1)"
      ba+=(--build-arg "$a=${v:-scratch}")
    done
    docker buildx build --builder "$LEM_BUILDER" --load --provenance=false --sbom=false "${ba[@]}" \
      --label org.opencontainers.image.source=https://github.com/lem-app/lem \
      --label "org.opencontainers.image.description=CI dependency layers of $f $stage; not a release" \
      --target "$stage" --file "$LEM_CHECKOUT/$f" --tag "$ref" "$LEM_CHECKOUT" || return 1
    out="$(docker push "$ref")" || return 1
    digest="$(sed -n 's/.*digest: \(sha256:[0-9a-f]\{64\}\).*/\1/p' <<<"$out" | tail -1)"
    [ -n "$digest" ] && [ "$(lem_deps_digest "$ref")" = "$digest" ] ||
      { echo "lem: deps: $ref does not name the digest its push gave (${digest:-none})" >&2; return 1; }
    "$COSIGN" sign --yes -a "lem-deps-hash=$h" "$LEM_DEPS_REPO@$digest" || return 1
    lem_deps_verify "$COSIGN" "$digest" "$h" || { echo "lem: deps: $LEM_DEPS_REPO@$digest does not verify" >&2; return 1; }
    lem_deps_enforces "$COSIGN" "$digest" ||
      { echo "lem: deps: cosign accepts $LEM_DEPS_REPO@$digest for any hash; refusing to publish" >&2; return 1; }
    docker image rm "$ref" >/dev/null 2>&1 || true
    echo "==> $f $stage ($args): pushed and signed $LEM_DEPS_REPO@$digest"
  done <<<"$LEM_DEPS_SPECS"
}

# lem_runners prints how many browser runners a local run of the runtime
# suite starts at once: a quarter of the machine's cores (each runner is a
# browser beside its fakes, and other checkouts' suites share the
# machine), 1 to 32. Past 32 the wall time is set by the slowest single
# tests, not by how many runners split the rest.
lem_runners() {
  local n
  n="$(nproc 2>/dev/null || echo 4)"
  n=$((n / 4))
  [ "$n" -ge 1 ] || n=1
  [ "$n" -le 32 ] || n=32
  echo "$n"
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
