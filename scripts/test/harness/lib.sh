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
# ---------------------------------------------------------------------------
# Shared state and helpers of the harness tests: counters, ok/bad/check, the fake git and docker.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------


REPO=/work/repo
cd "$REPO"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1" >&2; fails=$((fails + 1)); }
check() { # name, then a command that must succeed
  local name="$1"
  shift
  if "$@"; then ok "$name"; else bad "$name"; fi
}

# The first step of every job that runs steps in a queue run (sections 16, 17).
QUEUE_LIVE="$(cat <<'EOF'
      # A replaced queue group's ref is deleted: its run stops here. Only
      # "no such ref" (2) stops it; a failed lookup goes on, a live run too.
      - name: This queue group is still live
        if: github.event_name == 'merge_group'
        shell: bash
        working-directory: ${{ github.workspace }}
        run: |
          rc=0; GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=30 ls-remote --exit-code "https://github.com/$GITHUB_REPOSITORY" "$GITHUB_REF" >/dev/null || rc=$?; [ "$rc" != 2 ] || { echo "::error::$GITHUB_REF is gone: this queue group was replaced"; exit 1; }
EOF
)"

# ---- fakes ------------------------------------------------------------------
BIN=/work/bin
FAKE=/work/fake
mkdir -p "$BIN" "$FAKE"
cat >"$BIN/git" <<'EOF'
#!/usr/bin/env bash
[ "$*" = "rev-parse --show-toplevel" ] && { echo /work/repo; exit 0; }
echo "fake git: $*" >&2; exit 1
EOF
# The fake docker answers from the files in $FAKE, logs every call, logs
# every removal as REMOVAL, and fails the subcommands named in FAKE_FAIL
# (ps, volume_ls, network_ls, image_ls, image_inspect, buildx_history, inspect).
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
    # One network, or several (the old bulk form): each must exist.
    for n in $(printf '%s\n' "$@" | grep -v '^-' | grep -vx network | grep -vx inspect | grep -v '{{'); do
      awk -v n="$n" '$1 == n {f = 1} END {exit !f}' "$F/net_subnets" || { echo "Error: No such network: $n" >&2; exit 1; }
    done
    for n in $(printf '%s\n' "$@" | grep -v '^-' | grep -vx network | grep -vx inspect | grep -v '{{'); do
      awk -v n="$n" '$1 == n {print $2 " "}' "$F/net_subnets"
    done ;;
  image_ls)
    case "$all" in
      *dangling*) ;;
      *"label=org.lem.checkout="*) ;;
      *"label=org.lem.harness"*) out image_ids ;;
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
    while [ $# -gt 0 ]; do [ "$1" = --metadata-file ] && cp "$F/metadata" "$2"; shift; done ;;
  buildx_inspect) exit 1 ;;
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
chmod +x "$BIN/git" "$BIN/docker"
export PATH="$BIN:$PATH"

fake_reset() {
  rm -f "$FAKE"/*
  : >"$FAKE/calls"
}
removals() { grep -c '^REMOVAL' "$FAKE/calls" || true; }

# shellcheck source=../../lib/build.sh
REPO_ROOT="$REPO" . "$REPO/scripts/lib/build.sh"

