#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.


REPO=/work/repo
cd "$REPO"
fails=0
ok() { echo "ok   $1"; HT_ASKED=$((${HT_ASKED:-0} + 1)) HT_NAMES+="$1"$'\n'; }
bad() { echo "FAIL $1" >&2; HT_ASKED=$((${HT_ASKED:-0} + 1)) fails=$((fails + 1)) HT_NAMES+="$1"$'\n' HT_FAILED+="$HT_NOW $1"$'\n'; }
check() { # name, then a command that must succeed
  local name="$1"
  shift
  if "$@"; then ok "$name"; else bad "$name"; fi
}
not() { ! "$@"; }

# The first step of every job that runs steps in a queue run.
QUEUE_LIVE="$(cat <<'EOF'
      # A replaced queue group's ref is deleted: its run stops here. Only
      # "no such ref" (2) stops it; a failed lookup goes on, a live run too.
      - name: This queue group is still live
        id: live
        if: github.event_name == 'merge_group'
        shell: bash
        working-directory: ${{ github.workspace }}
        run: |
          rc=0; GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=30 ls-remote --exit-code "https://github.com/$GITHUB_REPOSITORY" "$GITHUB_REF" >/dev/null || rc=$?; [ "$rc" != 2 ] || { echo "::error::$GITHUB_REF is gone: this queue group was replaced"; exit 1; }
EOF
)"

BIN=/work/bin
FAKE=/work/fake
mkdir -p "$BIN" "$FAKE"
cat >"$BIN/git" <<'EOF'
#!/usr/bin/env bash
[ "$*" = "rev-parse --show-toplevel" ] && { echo /work/repo; exit 0; }
# go-test.sh's gofmt check: no Go files in the fake repository.
[ "${1:-}" = ls-files ] && exit 0
echo "fake git: $*" >&2; exit 1
EOF
# The fake docker answers from files in $FAKE, logs every call (removals as
# REMOVAL), and fails the subcommands named in FAKE_FAIL.
cat >"$BIN/docker" <<'EOF'
#!/usr/bin/env bash
F=/work/fake
all="$*"
key="$1"
case "$1" in volume | network | image | buildx) key="$1_${2:-}" ;; esac
echo "$all" >>"$F/calls"
for f in ${FAKE_FAIL:-}; do
  [ "$key" = "$f" ] && { echo "fake docker: $key fails" >&2; exit 1; }
done
# exec: like the real CLI, the listing dies of SIGPIPE when its reader quits.
out() { [ -f "$F/$1" ] && exec cat "$F/$1"; exit 0; }
case "$key" in
  # Like the real CLI, a `run -i` takes its input to the end: a writer into
  # it, such as go-test.sh's tar into gofmt's run, must not die of SIGPIPE
  # because the fake was quicker to exit than the writer to write.
  run) for a in "$@"; do case "$a" in -i | --interactive) cat >/dev/null; break ;; esac; done ;;
  ps)
    case "$all" in
      *'{{.Names}}'*) out ps ;;
      *) out ps_ids ;;
    esac ;;
  volume_ls) case "$all" in *-q*) ;; *) out volumes ;; esac ;;
  volume_inspect) out volume_checkout ;;
  network_ls)
    case "$all" in
      *"label=org.lem.harness"*) out hnetworks ;;
      *"--filter id="*) id="${all##*id=}"; grep -xF -- "${id%% *}" "$F/nets_left" 2>/dev/null; exit 0 ;;
      *--no-trunc*) out nets ;;
      *-q*) ;;
      *) out networks ;;
    esac ;;
  network_inspect)
    # As the real CLI: a line for each there is, and a failure for one gone.
    rc=0
    for n in $(printf '%s\n' "$@" | grep -v '^-' | grep -vx network | grep -vx inspect | grep -v '{{'); do
      awk -v n="$n" '$1 == n {s = s " " $2; f = 1} END {if (f) print n s; exit !f}' "$F/net_subnets" || { echo "Error: No such network: $n" >&2; rc=1; }
    done
    exit "$rc" ;;
  image_ls)
    case "$all" in
      *dangling*) ;;
      *"label=org.lem.checkout="*) ;;
      *"label=org.lem.harness"*)
        # As Docker 29 does, the untagged ones only where all are asked for.
        case "$all" in *" -a "*) cat "$F/untagged_ids" 2>/dev/null ;; esac
        out image_ids ;;
      *) out tags ;;
    esac ;;
  image_inspect)
    case "$all" in
      *Config.Labels*) out images ;;
      *'{{.Size}}'*) echo 0 ;;
      *'{{.Id}}'*) awk -v t="${!#}" '$1 == t {print $2; f = 1} END {exit !f}' "$F/tagmap" ;;
      *) grep -qxF -- "${!#}" "$F/digests" ;;
    esac ;;
  inspect) awk -v c="${!#}" '$1 == c {print $2, $3, $4; f = 1} END {exit !f}' "$F/containers" ;;
  buildx_bake)
    # $F/bake_fails: how many more bakes fail, each with its own error.
    n="$(cat "$F/bake_fails" 2>/dev/null || echo 0)"
    if [ "$n" -gt 0 ]; then
      echo $((n - 1)) >"$F/bake_fails"
      echo "ERROR: target certs: failed to solve: debian:x: failed to resolve source metadata for docker.io/library/debian:x: 503 Service Unavailable: failure $n" >&2
      exit 1
    fi
    while [ $# -gt 0 ]; do [ "$1" = --metadata-file ] && cp "$F/metadata" "$2"; shift; done ;;
  buildx_build)
    # $F/build_fails: how many more builds fail.
    n="$(cat "$F/build_fails" 2>/dev/null || echo 0)"
    if [ "$n" -gt 0 ]; then
      echo $((n - 1)) >"$F/build_fails"
      echo "ERROR: failed to build: failed to resolve source metadata for docker.io/library/debian:x: 503 Service Unavailable: failure $n" >&2
      exit 1
    fi ;;
  buildx_inspect) [ -f "$F/driver" ] || exit 1; cat "$F/driver" ;;
  buildx_create)
    while [ $# -gt 0 ]; do [ "$1" = --buildkitd-config ] && cp "$2" "$F/buildkitd"; shift; done ;;
  # The mirrors are the daemon's, read when it started: $BIN/sudo's restart.
  info) case "$all" in *Mirrors*) cat "$F/mirrors" 2>/dev/null || echo null ;; esac ;;
  buildx_*) ;;
  compose)
    case "$all" in
      *"build --print"*) echo '{}' ;;
      *down*) echo "REMOVAL: $all" >>"$F/calls" ;;
    esac ;;
  rm | volume_rm | network_rm | image_rm) echo "REMOVAL: $all" >>"$F/calls" ;;
  *) ;;
esac
EOF
# Lists the machine's addresses at once: where nothing can, no start is let go.
printf '#!/bin/sh\ncase "$*" in *route*) cat /work/fake/routes 2>/dev/null ;; esac\nexit 0\n' >"$BIN/ip"
chmod +x "$BIN/git" "$BIN/docker" "$BIN/ip"
export PATH="$BIN:$PATH"
# How full the machine's disk is decides no test but the disk's own.
export LEM_DISK_MIN=0

fake_reset() {
  rm -f "$FAKE"/*
  : >"$FAKE/calls"
}
removals() { grep -c '^REMOVAL' "$FAKE/calls" || true; }

# shellcheck source=../../lib/build.sh
REPO_ROOT="$REPO" . "$REPO/scripts/lib/build.sh"

