# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Lem's images are built on a BuildKit builder of Lem's own (LEM_BUILDER),
# whose cache is pruned to LEM_BUILD_CACHE_MAX; nothing here prunes another
# builder or anything not Lem's. Image tags are per checkout, so a build in
# another worktree can never change what this one runs. No per-run tags.

# A runner keeps no build cache past its job, so Lem's builder would only add
# the export into the daemon. A release's assets (LEM_BUILDER_OWN=1) must come
# from the same BuildKit on CI as on the maintainer's machine.
LEM_BUILDER_DAEMON=0
if [ -z "${LEM_BUILDER:-}" ] && [ "${GITHUB_ACTIONS:-}" = true ] && [ "${LEM_BUILDER_OWN:-}" != 1 ]; then
  LEM_BUILDER=default
  LEM_BUILDER_DAEMON=1
fi
LEM_BUILDER="${LEM_BUILDER:-lem}"
LEM_BUILD_CACHE_MAX="${LEM_BUILD_CACHE_MAX:-12884901888}" # 12 GiB
LEM_LABEL=org.lem.harness
LEM_CHECKOUT_LABEL=org.lem.checkout

# The id is of the worktree's own path, never the main checkout's: a rebuild
# replaces this checkout's images and no other's.
LEM_CHECKOUT="${REPO_ROOT:-$(git rev-parse --show-toplevel)}"
LEM_CHECKOUT_ID="$(printf '%s' "$LEM_CHECKOUT" | sha256sum | cut -c1-8)"
export LEM_CHECKOUT LEM_CHECKOUT_ID

# Many runs share one machine: agents in several checkouts start whole suites
# at once. A run is named by its process, BOOT/PID-NAMESPACE/PID/START, with
# the start time because a process number comes round again. Empty where the
# system does not say (no /proc): nothing below then does anything.
lem_proc_start() { # PID: its start time in REPLY; fails for one that has ended
  REPLY=
  { read -r REPLY <"/proc/$1/stat"; } 2>/dev/null || return 1
  # The command's name, in brackets, may hold spaces and brackets itself.
  # shellcheck disable=SC2086
  set -- ${REPLY##*) }
  REPLY="${20:-}"
  [ "${1:-Z}" != Z ]
}
lem_run_id() {
  local boot ns
  { read -r boot </proc/sys/kernel/random/boot_id; } 2>/dev/null && ns="$(readlink /proc/self/ns/pid)" &&
    lem_proc_start "$$" && printf '%s/%s/%s/%s\n' "$boot" "${ns//[!0-9]/}" "$$" "$REPLY" || true
}
LEM_RUN_LABEL=org.lem.run
LEM_RUN="$(lem_run_id)"
export LEM_RUN

# lem_run_gone RUN: exit 0 only on evidence. A run of another boot, machine or
# process namespace cannot be seen from here, nor another user's where /proc
# hides them (process 1 is hidden then too).
lem_run_gone() {
  [ -n "$LEM_RUN" ] && [[ "$1" =~ ^([0-9a-f-]+/[0-9]+)/([0-9]+)/([0-9]+)$ ]] || return 1
  local at="${BASH_REMATCH[1]}" pid="${BASH_REMATCH[2]}" start="${BASH_REMATCH[3]}"
  [ "$at" = "${LEM_RUN%/*/*}" ] && lem_proc_start 1 || return 1
  ! lem_proc_start "$pid" || [ "$REPLY" != "$start" ]
}

# Every container and network a harness makes carries its run, for lem_sweep (a
# compose project's network does, in the compose file), and no container writes
# core dumps: each crash of a browser would leave gigabytes in its container.
docker() {
  case "${1:-} ${2:-}" in
    "run "* | "create "*) command docker "$1" --ulimit core=0 --label "$LEM_RUN_LABEL=$LEM_RUN" "${@:2}" ;;
    "network create") command docker network create --label "$LEM_RUN_LABEL=$LEM_RUN" "${@:3}" ;;
    *) command docker "$@" ;;
  esac
}

# What the runs of every checkout share is kept in a directory of this user's.
lem_machine_dir() {
  local d="${LEM_MACHINE_DIR:-/tmp/lem-machine-$(id -u)}"
  [ -n "$LEM_RUN" ] && [ "${GITHUB_ACTIONS:-}" != true ] && command -v flock >/dev/null 2>&1 || return 1
  [ -e "$d" ] || mkdir -m 700 -- "$d" 2>/dev/null || [ -d "$d" ] || return 1
  # Another user's directory (or a link) is never written into.
  [ ! -L "$d" ] && [ -d "$d" ] && [ -O "$d" ] || return 1
  printf '%s\n' "$d"
}

# lem_sweep removes what runs that are gone left up: one killed outright tears
# nothing down, and its browsers and servers go on using the machine.
lem_sweep() {
  local d run what id project last="" gone=0
  d="$(lem_machine_dir)" || return 0
  (
    # One at a time: a second would find the same things.
    flock -n 9 || exit 0
    {
      docker ps -a --filter "label=$LEM_RUN_LABEL" --format "{{.Label \"$LEM_RUN_LABEL\"}}|container|{{.ID}}|"
      docker network ls --filter "label=$LEM_RUN_LABEL" \
        --format "{{.Label \"$LEM_RUN_LABEL\"}}|network|{{.ID}}|{{.Label \"com.docker.compose.project\"}}"
    } 2>/dev/null | sort -s -t'|' -k1,1 | while IFS='|' read -r run what id project; do
      if [ "$run" != "$last" ]; then
        last="$run" gone=0
        if lem_run_gone "$run"; then
          gone=1 run="${run%/*}"
          echo "==> removing what a run that is gone left up (process ${run##*/})" >&2
        fi
      fi
      [ "$gone" = 1 ] || continue
      case "$what $project" in
        "container ") docker rm -f "$id" ;;
        "network ") docker network rm "$id" ;;
        "network lem-"*) lem_teardown_project "$project" ;;
      esac </dev/null >/dev/null 2>&1 || true
    done
  ) 9>>"$d/sweep.lock"
}

# The machine's cores, shared by the suites of every checkout. A suite takes
# cores for each part it starts (a runner, a lane) and gives them back as the
# part ends: alone, it starts them all at once; beside others, as many as fit,
# and more as cores come free. Who is next: a selection before a whole suite,
# then the checkout holding the least, then who asked first. A checkout that
# holds nothing may start one part up to a quarter over the cores, so a new run
# does not sit out the suites already going.
#
# A share is a file in the machine's directory, named for the process that
# holds it. One whose process has ended counts for nothing and is removed by
# the next to ask, so a run however killed leaves nothing held.
#
#   lem_cores_take [--now | --small] CORES WHAT  # LEM_CORES_SHARE: the share
#   lem_cores_give SHARE                         # else it ends with the script
#
# --now, for a selection someone is waiting on: counted, and never waits.
# --small: a selection's further parts. On a CI runner, whose one job has all
# of it, nothing is taken and nothing waits.
LEM_CORES_SHARE=
LEM_CORES_N=0
# What a runner with its topology, a lane or a box takes.
LEM_PART_CORES=2
# The dashboard check starts a worker for each core it sees.
lem_dashboard_cpus() {
  local n
  n="$(nproc)"
  [ "$n" -le 16 ] || n=16
  echo "$n"
}
lem_cores_take() {
  local class=1 want total what d f asked=$SECONDS say=0
  case "$1" in --now) class=now; shift ;; --small) class=0; shift ;; esac
  want="$1" what="$2" LEM_CORES_SHARE=
  d="$(lem_machine_dir)" || return 0
  total="$(nproc)" || return 0
  [ "$want" -le "$total" ] || want="$total"
  LEM_CORES_N=$((LEM_CORES_N + 1))
  f="$d/share.${LEM_RUN//\//.}.$LEM_CORES_N"
  until lem_cores_try "$d" "$f" "$want" "$total" "$class" "$what"; do
    if [ $((SECONDS - asked)) -ge "$say" ]; then
      echo "==> $what: waiting for $want of the machine's $total cores; held by $REPLY" >&2
      say=$((SECONDS - asked + 60))
    fi
    sleep 1
  done
  [ "$say" = 0 ] || echo "==> $what: has its $want cores after $((SECONDS - asked)) s" >&2
  LEM_CORES_SHARE="$f"
}
lem_cores_give() { [ -z "$1" ] || rm -f -- "$1"; }

# One try, under the lock. Fails with who holds the cores in REPLY.
lem_cores_try() {
  local d="$1" mine="$2" want="$3" total="$4" class="$5" what="$6"
  local f n state c t co w pid start held=0 ticket=0 best="" next="" k
  local -A by=() live=() holder=()
  local -a waiting=() id=()
  exec 9>>"$d/cores.lock"
  # Without the lock the counting is off, never the run.
  flock --timeout 30 9 || { exec 9>&-; return 0; }
  for f in "$d"/share.*; do
    IFS=. read -ra id <<<"${f##*/}"
    [ "${id[1]:-}/${id[2]:-}" = "${LEM_RUN%/*/*}" ] || { [ "${id[1]:-}" = "${LEM_RUN%%/*}" ] || rm -f -- "$f"; continue; }
    pid="${id[3]}" start="${id[4]}"
    if [ -z "${live[$pid.$start]:-}" ]; then
      live[$pid.$start]=0
      if lem_proc_start "$pid" && [ "$REPLY" = "$start" ]; then live[$pid.$start]=1; fi
    fi
    [ "${live[$pid.$start]}" = 1 ] || { rm -f -- "$f"; continue; }
    { IFS='|' read -r n state c t co w <"$f"; } 2>/dev/null || continue
    [ "$t" -le "$ticket" ] || ticket="$t"
    if [ "$state" = held ]; then
      held=$((held + n)) by[$co]=$((${by[$co]:-0} + n))
      k="${co##*/} ($w)"
      holder[$k]=$((${holder[$k]:-0} + n))
    else
      waiting+=("$c|$t|$co|$f")
    fi
  done
  t=$((ticket + 1)) state=held
  if [ "$class" != now ]; then
    if [ -f "$mine" ]; then IFS='|' read -r n state c t co w <"$mine"; else waiting+=("$class|$t|$LEM_CHECKOUT|$mine"); fi
    state=held
    for k in "${waiting[@]}"; do
      IFS='|' read -r c n co f <<<"$k"
      printf -v k '%s %09d %012d' "$c" "${by[$co]:-0}" "$n"
      if [ -z "$best" ] || [[ "$k" < "$best" ]]; then best="$k" next="$f"; fi
    done
    [ "$next" = "$mine" ] && { [ $((held + want)) -le "$total" ] ||
      { [ "${by[$LEM_CHECKOUT]:-0}" = 0 ] && [ $((held + want)) -le $((total * 5 / 4)) ]; }; } || state=waiting
  fi
  echo "$want|$state|$class|$t|$LEM_CHECKOUT|$what" >"$mine"
  exec 9>&-
  REPLY="$(for k in "${!holder[@]}"; do echo "${holder[$k]} $k"; done | sort -rn | sed -n '1,5s/^\([0-9]*\) \(.*\)/\2: \1/p' | paste -sd, | sed 's/,/, /g')"
  [ "$state" = held ]
}

lem_image_ids() {
  local r
  for r in "$@"; do
    printf '%s %s\n' "$r" "$(docker image inspect --format '{{.Id}}' "$r" 2>/dev/null || echo -)"
  done
}

# lem_check_images RECORD PROJECT: run before every `docker compose up` and
# `run`. Compose recreates containers whose image ID changed behind their
# tag, so a moved tag would otherwise silently replace the topology with
# other code.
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

# A failed listing, or a failed inspect of a network still listed, fails:
# a missed subnet could be picked again.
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

# A /24 picked is used only once compose makes its network, minutes later, so
# concurrent runs (any checkout) could pick the same one: the pick is made
# under a host-wide lock and reserved in LEM_SUBNET_DIR by the picker's pid.
LEM_SUBNET_DIR="${LEM_SUBNET_DIR:-/tmp/lem-subnets-$(id -u)}"

# lem_pick_subnet WHAT [PREFIX...] prints 172.30.N, a free /24 not among PREFIX.
# N is 30 to 229: go-test.sh's networks are /28s of 172.30.240.0/20.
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

# lem_build_retry COMMAND...: a build pulls base images and packages, and a
# runner's network drops a connection now and then, which fails the job before
# any test has run. On a runner the build alone is tried up to three times
# (LEM_BUILD_ATTEMPTS, anywhere); elsewhere once, so the person at the
# keyboard sees the error at once. Each attempt prints what it printed, so a
# build that is wrong still fails, with its own error from the last attempt.
lem_build_retry() {
  local n="${LEM_BUILD_ATTEMPTS:-}" i=1 rc
  [ -n "$n" ] || { [ "${GITHUB_ACTIONS:-}" = true ] && n=3 || n=1; }
  case "$n" in *[!0-9]*) n=1 ;; esac
  while :; do
    "$@" && return 0
    rc=$?
    [ "$i" -lt "$n" ] || return "$rc"
    echo "lem: build attempt $i of $n failed (exit $rc); trying again in $((i * ${LEM_BUILD_BACKOFF:-10})) s" >&2
    sleep "$((i * ${LEM_BUILD_BACKOFF:-10}))"
    i=$((i + 1))
  done
}

# lem_compose_build COMPOSE-COMMAND... prints "<tag> <image ID>", the IDs from
# the build's own metadata, not from the tags afterwards.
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
  if ! lem_build_retry docker buildx bake --builder "$LEM_BUILDER" --progress "${LEM_BAKE_PROGRESS:-auto}" \
    --file "$def" --metadata-file "$meta" "${deps[@]}" >&2; then
    rm -f "$def" "$meta"
    return 1
  fi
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

# lem_build_once FILE COMMAND...: prints the image record: FILE's, if a run
# sharing FILE has built, else what COMMAND builds and prints, kept in FILE.
# A build names new image IDs even when nothing changed, so two runs of one
# checkout that each build abort each other on the moved tags: runs started
# together (a gate's checks) share one build. FILE is the caller's to make
# fresh: a record from an earlier run names another tree's images.
lem_build_once() {
  local file="$1" rec
  shift
  command -v flock >/dev/null 2>&1 || { echo "lem: flock not found (util-linux)" >&2; return 1; }
  (
    flock 9 || exit 1
    [ ! -s "$file" ] || exit 0
    rec="$("$@")" || exit 1
    printf '%s\n' "$rec" >"$file.tmp" && mv -- "$file.tmp" "$file"
  ) 9>>"$file.lock" || return 1
  cat -- "$file"
}

# On a runner (the daemon's builder, never a release build) each stage of
# LEM_DEPS_SPECS may come prebuilt from publish-main.yml, used only by a digest
# whose keyless signature names that workflow on main of this repository.
LEM_DEPS_REPO=ghcr.io/lem-app/lem-ci-deps
LEM_DEPS_IDENTITY=https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main
# "<Dockerfile> <stage> [ARG=value...]", the build arguments as the job passes them.
LEM_DEPS_SPECS='docker/go.Dockerfile go-deps
web/tests-runtime/images/Dockerfile go-deps
web/tests-runtime/images/Dockerfile dash-deps
web/tests-runtime/images/Dockerfile playwright-deps
e2e/images/Dockerfile go-deps
e2e/images/Dockerfile dash-deps
e2e/images/Dockerfile playwright-deps'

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

# lem_deps_hash FILE STAGE [ARG=value...]: the hash covers every input of the
# stage, so it fails unless every image is pinned by digest, only regular
# files are copied, and there is no ADD or mount.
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

lem_deps_platform() {
  local m
  m="$(uname -m)"
  case "$m" in x86_64) m=amd64 ;; aarch64) m=arm64 ;; esac
  printf 'linux/%s\n' "$m"
}

lem_deps_digest() {
  local d
  d="$(docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' 2>/dev/null | jq -r .digest 2>/dev/null)" &&
    [[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] && printf '%s\n' "$d"
}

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

# A cosign that ignored -a would let any digest main signed stand for any hash.
LEM_DEPS_NOHASH=0000000000000000000000000000000000000000000000000000000000000000
lem_deps_enforces() {
  ! lem_deps_verify "$1" "$2" "$LEM_DEPS_NOHASH"
}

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

lem_deps_image() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "$LEM_BUILDER_DAEMON" = 1 ] && [ "${LEM_BUILDER_OWN:-}" != 1 ] || return 1
  local h digest cosign
  h="$(lem_deps_hash "$@")" || return 1
  digest="$(lem_deps_digest "$LEM_DEPS_REPO:deps-$h")" || { echo "==> deps: $1 $2: none published; building it" >&2; return 1; }
  cosign="$(lem_deps_cosign)" || { echo "==> deps: no verified cosign; building $1 $2" >&2; return 1; }
  lem_deps_verify "$cosign" "$digest" "$h" || { echo "==> deps: $LEM_DEPS_REPO@$digest is not signed by main; building $1 $2" >&2; return 1; }
  if [ ! -e "$RUNNER_TEMP/lem-deps-enforced" ]; then
    lem_deps_enforces "$cosign" "$digest" || { echo "==> deps: cosign ignores the signed hash; building $1 $2" >&2; return 1; }
    : >"$RUNNER_TEMP/lem-deps-enforced"
  fi
  docker pull -q "$LEM_DEPS_REPO@$digest" >/dev/null 2>&1 || { echo "==> deps: pull failed; building $1 $2" >&2; return 1; }
  echo "==> deps: $1 $2 from $LEM_DEPS_REPO@$digest" >&2
  printf '%s@%s\n' "$LEM_DEPS_REPO" "$digest"
}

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
      if [ "$f" != "${last:-}" ]; then
        mapfile -t c < <(lem_deps_contexts "$f")
        last="$f"
      fi
      for ((i = 1; i < ${#c[@]}; i += 2)); do
        printf '%s\n' --set "$t.contexts.${c[i]%%=*}=${c[i]#*=}"
      done
    done
}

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
    # default gets deploy/pins.env's value, else scratch. The hash refuses it
    # in the stages built, so it cannot change them.
    for a in $(awk 'toupper($1) == "FROM" {exit} toupper($1) == "ARG" && $2 !~ /=/ {print $2}' "$LEM_CHECKOUT/$f"); do
      [[ " $args " == *" $a="* ]] && continue
      v="$(sed -n "s/^$a=//p" "$LEM_CHECKOUT/deploy/pins.env" 2>/dev/null | tail -1)"
      ba+=(--build-arg "$a=${v:-scratch}")
    done
    lem_build_retry docker buildx build --builder "$LEM_BUILDER" --load --provenance=false --sbom=false "${ba[@]}" \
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

# A quarter of the cores, 1 to 32: past 32 the wall time is set by the
# slowest single tests.
lem_runners() {
  local n
  n="$(nproc 2>/dev/null || echo 4)"
  n=$((n / 4))
  [ "$n" -ge 1 ] || n=1
  [ "$n" -le 32 ] || n=32
  echo "$n"
}

lem_checkout_footprint() {
  local ids size
  ids="$(docker image ls --filter "label=$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" --format '{{.ID}}' 2>/dev/null | sort -u)" || return 0
  size="$(xargs -r docker image inspect --format '{{.Size}}' <<<"$ids" 2>/dev/null | awk '{s+=$1} END {printf "%.2f", s/1e9}')"
  echo "==> this checkout's images: $(grep -c . <<<"$ids") ($size GB nominal, shared layers counted in each); remove them with: scripts/e2e-clean.sh --mine --yes"
}

# lem_retried_record_ok COPIED DIR LOG: with LEM_RETRIED_PASS=report a test
# that passed only on retry does not fail the run, so its retried.json record
# is all that names it.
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
# is gone. Exit 1: it exists; 2: cannot tell.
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

# Output directories are deleted before a run and may point anywhere, so a
# path must be inside this checkout or a temporary directory and not hold the
# checkout or HOME, and a directory is deleted only if it carries
# LEM_OUT_MARKER. Parents created are never marked, so they are never emptied
# with whatever was put in them since.
LEM_OUT_MARKER=.lem-harness-out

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
  # the checkout, HOME, or holds either.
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

# lem_fresh_out PATH [DEFAULT]: an unmarked, non-empty DEFAULT (an older
# harness's output) is moved aside, never deleted.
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
  rm -rf --one-file-system -- "$r" || return 1
  lem_out_dir "$r"
}

# LEM_BUILDER comes from the environment, so nothing prunes or removes a
# builder without this mark.
LEM_BUILDER_MARK=LEM_HARNESS_BUILDER=1

lem_builder_is_ours() {
  local name="${1:-$LEM_BUILDER}"
  [ "$(docker buildx inspect "$name" 2>/dev/null | awk '/^Driver:/ {print $2; exit}')" = docker-container ] || return 1
  docker inspect "buildx_buildkit_${name}0" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null |
    grep -qx "$LEM_BUILDER_MARK"
}

# Docker Hub refuses some of GitHub's runners outright, which no further attempt
# on the same runner gets past. So there, its images are asked for from
# Google's public cache of it first, with no account; what the cache lacks or
# fails to answer comes from Docker Hub as before. The digests the images are
# pinned by are checked whoever answers. LEM_HUB_MIRROR=0 leaves a run on
# Docker Hub alone; 1 gives the cache to a builder of Lem's own as well, which
# a release's does not have. Never on anyone's own machine, a self-hosted
# runner's included: it restarts the daemon.
LEM_HUB_MIRROR_HOST=mirror.gcr.io

lem_hub_mirror_on() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] &&
    [ "${LEM_HUB_MIRROR:-$LEM_BUILDER_DAEMON}" = 1 ]
}

lem_hub_mirror_set() {
  docker info --format '{{json .RegistryConfig.Mirrors}}' 2>/dev/null | grep -qF "//$LEM_HUB_MIRROR_HOST"
}

# lem_hub_mirror fails no build: without the cache, Docker Hub is still there.
lem_hub_mirror() {
  lem_hub_mirror_on || return 0
  lem_hub_mirror_set && return 0
  local conf=/etc/docker/daemon.json old new running rc=1
  # The restart would stop them.
  running="$(docker ps -q)" && [ -z "$running" ] ||
    { echo "lem: containers are running; images come from Docker Hub alone" >&2; return 0; }
  old="$(mktemp)"
  new="$(mktemp)"
  sudo cat "$conf" >"$old" 2>/dev/null || echo '{}' >"$old"
  # A restart, not a reload: the daemon's BuildKit reads its mirrors once.
  if jq --arg m "https://$LEM_HUB_MIRROR_HOST" '."registry-mirrors" = [$m]' "$old" >"$new" &&
    sudo dockerd --validate --config-file "$new" >/dev/null 2>&1 &&
    sudo install -m 0644 "$new" "$conf"; then
    if sudo systemctl restart docker && lem_hub_mirror_set; then
      rc=0
    else
      { sudo install -m 0644 "$old" "$conf"; sudo systemctl reset-failed docker; sudo systemctl restart docker; } || true
    fi
  fi
  rm -f "$old" "$new"
  if [ "$rc" = 0 ]; then
    echo "==> Docker Hub's images: from $LEM_HUB_MIRROR_HOST first, then Docker Hub" >&2
  else
    echo "lem: could not set $LEM_HUB_MIRROR_HOST up; images come from Docker Hub alone" >&2
  fi
  return 0
}

# GitHub's runners come signed in to Docker Hub with an account of GitHub's.
# When Docker Hub refuses that account it refuses every pull, public images and
# those the cache has included, so they are asked for with no account, for a
# release's build too: who serves the images is the same. Never on anyone's own
# machine, whose sign-in is theirs.
lem_hub_logout() {
  [ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || return 0
  docker logout >/dev/null 2>&1 || true
}

lem_builder() {
  lem_sweep
  lem_hub_logout
  lem_hub_mirror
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
  if lem_hub_mirror_on; then
    printf '[registry."docker.io"]\n  mirrors = ["%s"]\n' "$LEM_HUB_MIRROR_HOST" >>"$conf"
  fi
  docker buildx create --name "$LEM_BUILDER" --driver docker-container \
    --driver-opt "env.$LEM_BUILDER_MARK" --buildkitd-config "$conf" --bootstrap >/dev/null
  local rc=$?
  rm -f "$conf"
  return "$rc"
}

lem_after_build() {
  docker image prune --force --filter "label=$LEM_LABEL" >/dev/null 2>&1 || true
  lem_builder_is_ours || return 0
  docker buildx prune --builder "$LEM_BUILDER" --force --max-used-space "$LEM_BUILD_CACHE_MAX" >/dev/null 2>&1 ||
    docker buildx prune --builder "$LEM_BUILDER" --force --keep-storage "$LEM_BUILD_CACHE_MAX" >/dev/null 2>&1 || true
}

lem_footprint() {
  local images cache
  images="$(docker image ls --filter "label=$LEM_LABEL" --format '{{.ID}}' | sort -u |
    xargs -r docker image inspect --format '{{.Size}}' | awk '{s+=$1} END {printf "%.2f", s/1e9}')"
  cache="$(docker buildx du --builder "$LEM_BUILDER" 2>/dev/null | awk '/^Total:/ {print $2}')"
  echo "lem images: ${images:-0} GB (sum of image sizes, shared base layers counted in each); builder $LEM_BUILDER cache: ${cache:-0}"
}

# lem_teardown_project goes by the project label, so it works whatever state
# the run or the compose file's interpolation is in.
lem_teardown_project() {
  local p="$1" label="label=com.docker.compose.project=$1" c v n left
  docker compose --project-name "$p" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  # A listing that fails is a failed teardown, never "nothing left".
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
