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
# Tests of the harness scripts' guards. CONTAINER ONLY: it plants dangerous
# values (HOME, /, .., a symlink to HOME) for the output-directory guard,
# and runs e2e-clean.sh for real against a fake `docker`. Run it through
# scripts/harness-test.sh (docker/harness-test.Dockerfile), never directly.
#
#   1. output directories (lem_out_check, lem_out_dir, lem_fresh_out):
#      refused values delete nothing; only marked directories are emptied;
#   2. --stale's evidence (lem_checkout_gone): unreachable is not gone;
#   3. every Docker listing fails closed: e2e-clean.sh (all modes), the
#      image guard, the teardown, the runtime harness's foreign-run check;
#   4. e2e-clean.sh --stale picks only checkouts shown to be gone;
#   5. --mine refuses, even with --force, when another checkout runs in a
#      chosen project;
#   6. the image record comes from the build's metadata, and a tag moved
#      right after the build is caught; a runner of another image is caught;
#   and the runtime lock times out instead of waiting forever;
#   7. coturn's log, with the relay meter, is rotated by size (lem-common.sh).
#   8. scripts/check-terms.sh fails on the engine's old name, passes what its
#      allowlist allows, and an allowed spelling covers only itself.
#   9. lem.env's LEM_ORIGIN_ACME_CNAME takes only a name kept for the frames'
#      challenge, and the certificate guard fails closed without openssl.
#  10. scripts/hooks/host-guard.sh (the Claude Code hook): a table of command
#      lines it refuses and lets pass, its JSON input, and its wiring in
#      .claude/settings.json.
#  11. scripts/check-patch-ledger.sh fails on an imported file changed
#      without docs/fork/UPSTREAM.md, in a scratch repository (real git).
#  12. scripts/check-license-headers.sh fails on an AGPL header on an
#      imported file, as on a Lem file without one.
#  ... and, last, the staging and promotion scripts
#      (scripts/test/staging-test.sh): lem-green's table is release-check's,
#      what staging deploys and refuses, revert, lock, and what
#      lem-promote refuses.
# ---------------------------------------------------------------------------

set -uo pipefail

if [ "${LEM_HARNESS_TEST_CONTAINER:-}" != 1 ] || [ ! -f /.dockerenv ] || [ "$(id -u)" = 0 ]; then
  echo "harness-test: runs only in its container, as a non-root user (scripts/harness-test.sh)" >&2
  exit 2
fi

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
      *working_dir*) out ps_wd ;;
      *) out ps_ids ;;
    esac ;;
  volume_ls) case "$all" in *-q*) ;; *) out volumes ;; esac ;;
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

# shellcheck source=../lib/build.sh
REPO_ROOT="$REPO" . "$REPO/scripts/lib/build.sh"

# ---- 1. output directories --------------------------------------------------
T=/tmp/ht
mkdir -p "$T"
# A sentinel in each place a refused value names: it must survive.
plant() { mkdir -p "$1" && : >"$1/sentinel-$2"; }
plant "$HOME" home
plant "$REPO/e2e" checkout
plant "$T/unmarked" unmarked
ln -sfn "$HOME" "$T/to-home"
ln -sfn "$HOME" "$REPO/e2e/to-home"
ln -sfn / "$T/to-root"
mkdir -p /work/srv && : >/work/srv/sentinel-outside
refused() { # name, value
  local out
  if out="$(lem_fresh_out "$2" 2>&1)"; then bad "out: $1 ($2) refused  [accepted: $out]"; else ok "out: $1 ($2) refused"; fi
}
refused "HOME" "$HOME"
refused "HOME, with a trailing slash" "$HOME/"
refused "/" /
refused "the checkout" "$REPO"
refused ".. from the checkout" ..
refused "the checkout's parent" /work
refused "HOME's parent" /home
refused "/tmp itself" /tmp
refused "an empty value" ""
refused "a symlink to HOME under /tmp" "$T/to-home"
refused "a symlink to HOME inside the checkout" "$REPO/e2e/to-home"
refused "a symlink to /" "$T/to-root"
refused "a path through a symlink to HOME" "$T/to-home/sub"
refused "outside the checkout and temp" /work/srv
refused "an unmarked, non-empty directory" "$T/unmarked"
check "out: nothing refused was deleted" \
  test -f "$HOME/sentinel-home" -a -f "$REPO/e2e/sentinel-checkout" -a -f "$T/unmarked/sentinel-unmarked" -a -f /work/srv/sentinel-outside -a -L "$T/to-home"
# HOME inside /tmp: /tmp/h and its parents are refused.
(
  HOME=/tmp/hh
  plant "$HOME" h
  lem_fresh_out /tmp/hh >/dev/null 2>&1 && exit 1
  lem_fresh_out /tmp/hh/.. >/dev/null 2>&1 && exit 1
  test -f /tmp/hh/sentinel-h
) && ok "out: HOME under /tmp, and its parent, refused" || bad "out: HOME under /tmp, and its parent, refused"
# The refusal of HOME, the checkout and their parents, reached: each of these
# carries the marker and lies under /tmp, so only that refusal stands
# between it and deletion.
(
  HOME=/tmp/b1h
  plant "$HOME" h && : >"$HOME/$LEM_OUT_MARKER"
  ! lem_fresh_out /tmp/b1h >/dev/null 2>&1 && test -f /tmp/b1h/sentinel-h
) && ok "out: a MARKED HOME under /tmp is refused, contents kept" || bad "out: a MARKED HOME under /tmp is refused, contents kept"
(
  HOME=/tmp/b1hp/h
  plant /tmp/b1hp p && : >/tmp/b1hp/$LEM_OUT_MARKER && plant "$HOME" h
  ! lem_fresh_out /tmp/b1hp >/dev/null 2>&1 && test -f /tmp/b1hp/sentinel-p -a -f /tmp/b1hp/h/sentinel-h
) && ok "out: a MARKED parent of HOME under /tmp is refused, contents kept" || bad "out: a MARKED parent of HOME under /tmp is refused, contents kept"
(
  LEM_CHECKOUT=/tmp/runs/co
  plant /tmp/runs p && : >/tmp/runs/$LEM_OUT_MARKER
  plant /tmp/runs/co c && : >/tmp/runs/co/$LEM_OUT_MARKER
  ! lem_fresh_out /tmp/runs/co >/dev/null 2>&1 && test -f /tmp/runs/co/sentinel-c
) && ok "out: a MARKED checkout under /tmp is refused, contents kept" || bad "out: a MARKED checkout under /tmp is refused, contents kept"
(
  LEM_CHECKOUT=/tmp/runs/co
  ! lem_fresh_out /tmp/runs >/dev/null 2>&1 && test -f /tmp/runs/sentinel-p -a -f /tmp/runs/co/sentinel-c
) && ok "out: a MARKED parent of a checkout under /tmp is refused, contents kept" || bad "out: a MARKED parent of a checkout under /tmp is refused, contents kept"
# Accepted: a new directory is made and marked, its new parents are not; a
# marked one is emptied; an empty unmarked one is adopted.
d="$(lem_fresh_out "$T/new/a/b")"
check "out: a new directory is made and marked; the parents it made are not" \
  test "$d" = "$T/new/a/b" -a -f "$T/new/a/b/$LEM_OUT_MARKER" -a ! -e "$T/new/a/$LEM_OUT_MARKER" -a ! -e "$T/new/$LEM_OUT_MARKER"
: >"$T/new/a/user-notes"
check "out: a parent it made, given a file since, named as output: refused, file kept" \
  bash -c '. scripts/lib/build.sh; ! lem_fresh_out /tmp/ht/new/a >/dev/null 2>&1 && test -f /tmp/ht/new/a/user-notes'
: >"$T/new/a/b/old-log"
d="$(lem_fresh_out "$T/new/a/b")"
check "out: a marked directory is emptied and marked again" test ! -e "$T/new/a/b/old-log" -a -f "$T/new/a/b/$LEM_OUT_MARKER"
mkdir -p "$T/empty"
check "out: an empty unmarked directory is adopted" bash -c '. scripts/lib/build.sh && lem_fresh_out /tmp/ht/empty >/dev/null && test -f /tmp/ht/empty/.lem-harness-out'
(cd "$REPO" && d="$(lem_fresh_out e2e/out)" && test "$d" = "$REPO/e2e/out" -a -f "$REPO/e2e/out/$LEM_OUT_MARKER") &&
  ok "out: a relative path inside the checkout" || bad "out: a relative path inside the checkout"
# The default directory left unmarked by an older harness: moved aside, not
# deleted, and the run goes on; the same directory named as a non-default
# output is refused.
mkdir -p "$REPO/web/tests-runtime/out/playwright" && : >"$REPO/web/tests-runtime/out/playwright/trace"
check "out: an unmarked non-default directory is still refused" \
  bash -c '. scripts/lib/build.sh; ! lem_fresh_out /work/repo/web/tests-runtime/out /work/repo/e2e/out >/dev/null 2>&1 && test -f /work/repo/web/tests-runtime/out/playwright/trace'
mig="$(lem_fresh_out "$REPO/web/tests-runtime/out" "$REPO/web/tests-runtime/out" 2>&1 >/dev/null)"
old="$(ls -d "$REPO"/web/tests-runtime/out.old-* 2>/dev/null)"
check "out: the default directory, unmarked: moved aside (contents kept), said in one line, made afresh" \
  test -n "$old" -a -f "$old/playwright/trace" -a -f "$REPO/web/tests-runtime/out/$LEM_OUT_MARKER" -a "$(grep -c 'moved to' <<<"$mig")" = 1
lem_fresh_out "$REPO/web/tests-runtime/out" "$REPO/web/tests-runtime/out" >/dev/null 2>&1
check "out: the moved-aside directory is never deleted by a later run" test -f "$old/playwright/trace"
check "out: lem_out_dir deletes nothing" bash -c ': >/tmp/ht/new/a/b/keep && . scripts/lib/build.sh && lem_out_dir /tmp/ht/new/a/b >/dev/null && test -f /tmp/ht/new/a/b/keep'

# ---- 2. --stale's evidence --------------------------------------------------
G=/tmp/gone
mkdir -p "$G/parent" "$G/nogit" "$G/withgit/.git" "$G/locked/wt" "$G/pathlocked"
chmod 000 "$G/locked" "$G/pathlocked"
gone() { lem_checkout_gone "$1"; echo $?; }
check "gone: parent searchable, path absent" test "$(gone "$G/parent/wt")" = 0
check "gone: exists without .git" test "$(gone "$G/nogit")" = 0
check "gone: exists with .git: not gone" test "$(gone "$G/withgit")" = 1
check "gone: parent unsearchable: cannot tell" test "$(gone "$G/locked/wt")" = 2
check "gone: path unsearchable: cannot tell" test "$(gone "$G/pathlocked")" = 2
check "gone: parent missing: cannot tell" test "$(gone "$G/no-such-parent/wt")" = 2
check "gone: relative: cannot tell" test "$(gone "relative/wt")" = 2
check "gone: empty: cannot tell" test "$(gone "")" = 2

# ---- 3. Docker listings fail closed -----------------------------------------
# A live run of another checkout: project lem-e2e-aaaaaaaa-x-chromium. Its
# containers carry org.lem.checkout=/work/repo, inherited from an image of
# this checkout: the compose directory, not the label, says whose run it is.
fixture_live() {
  fake_reset
  cat >"$FAKE/ps" <<'EOF'
lem-e2e-aaaaaaaa-x-chromium-control-1|running|lem-e2e-aaaaaaaa-x-chromium|/other/checkout/e2e|/work/repo|e2e
lem-e2e-aaaaaaaa-x-chromium-dns-1|running|lem-e2e-aaaaaaaa-x-chromium|/other/checkout/e2e|/work/repo|e2e
EOF
  printf 'lem-e2e-aaaaaaaa-x-chromium\n' >"$FAKE/volumes"
  printf 'lem-e2e-aaaaaaaa-x-chromium\n' >"$FAKE/networks"
  printf 'lem-e2e/control:dev-aaaaaaaa\n' >"$FAKE/tags"
  printf 'sha256:1111\n' >"$FAKE/image_ids"
  printf 'sha256:1111|/other/checkout|lem-e2e/control:dev-aaaaaaaa \n' >"$FAKE/images"
}
clean() { bash scripts/e2e-clean.sh "$@" </dev/null 2>&1; }

fixture_live
out="$(clean --yes)"
code=$?
check "clean: a live run of another checkout refuses the full clean" \
  test "$code" -ne 0 -a "$(removals)" = 0
check "clean: the refusal names it another checkout's (by its compose directory, not an inherited label)" \
  grep -q "chromium-control-1 (ANOTHER CHECKOUT: /other/checkout)" <<<"$out"
# The bundle test's projects run from deploy/<dir>: their checkout is the
# directory above deploy/, never deploy/<dir> itself (which --stale would
# otherwise take for a checkout without .git, and so for a gone one).
fixture_live
printf '%s\n' 'lem-e2e-aaaaaaaa-bundle-x-cp-control-1|running|lem-e2e-aaaaaaaa-bundle-x-cp|/other/checkout/deploy/control|/work/repo|bundle' >>"$FAKE/ps"
out="$(clean --yes)"
check "clean: a bundle project's checkout is the directory above deploy/" \
  grep -q "bundle-x-cp-control-1 (ANOTHER CHECKOUT: /other/checkout)" <<<"$out"
for f in ps volume_ls network_ls image_ls image_inspect; do
  for mode in "" --mine --stale; do
    for act in --yes --dry-run; do
      fixture_live
      # shellcheck disable=SC2086
      out="$(FAKE_FAIL=$f clean $mode $act)"
      code=$?
      # Not every mode makes every listing (scoped modes skip the full tag
      # list); a listing it makes must fail it, and nothing may go.
      if grep -q "^${f/_/ }" "$FAKE/calls" || [ "$f" = ps ]; then
        if [ "$code" -ne 0 ] && [ "$(removals)" = 0 ] && grep -q 'failed; refusing' <<<"$out" && ! grep -q 'will remove' <<<"$out"; then
          ok "clean ${mode:-(full)} $act: a failing \`docker ${f/_/ }\` refuses, removes nothing"
        else
          bad "clean ${mode:-(full)} $act: a failing \`docker ${f/_/ }\` refuses, removes nothing  [rc=$code removals=$(removals)]"
        fi
      fi
    done
  done
done
# buildx history failing counts as a live build (only with a builder of ours:
# here there is none, so the full clean must still not remove the live run).
fixture_live
: >"$FAKE/ps"
out="$(FAKE_FAIL=buildx_history clean --yes)"
check "clean: sanity: nothing live, the fake records removals" test "$(removals)" != 0

# The image guard: a failing ps fails it.
check "guard: lem_check_images fails when docker ps fails" \
  bash -c '. scripts/lib/build.sh; ! FAKE_FAIL=ps lem_check_images "" lem-e2e-x 2>/dev/null'
# The teardown: a failing listing is a failed teardown, and removes nothing.
fake_reset
check "teardown: a failing listing fails it" bash -c '. scripts/lib/build.sh; ! FAKE_FAIL=volume_ls lem_teardown_project lem-e2e-x 2>/dev/null'
check "teardown: ... and removes nothing but compose's own down" test "$(grep '^REMOVAL' "$FAKE/calls" | grep -vc 'compose' || true)" = 0
# The runtime harness's check for another checkout's lem-rt: fails closed,
# and is not fooled by a long listing (no SIGPIPE path).
fake_reset
printf "d:%s\n" "$REPO/web/tests-runtime" >"$FAKE/ps_wd"
check "rt: only this checkout's lem-rt running: not foreign" bash -c '. scripts/lib/build.sh; ! lem_foreign_running lem-rt /work/repo/web/tests-runtime'
{ for i in $(seq 1 5000); do echo d:/other/checkout/web/tests-runtime; done; } >"$FAKE/ps_wd"
# Under pipefail, as in runtime-e2e.sh.
check "rt: another checkout's lem-rt running (long listing): foreign" bash -c 'set -o pipefail; . scripts/lib/build.sh; lem_foreign_running lem-rt /work/repo/web/tests-runtime'
printf 'd:\n' >"$FAKE/ps_wd"
check "rt: a lem-rt container without a compose directory: foreign" bash -c '. scripts/lib/build.sh; lem_foreign_running lem-rt /work/repo/web/tests-runtime'
check "rt: docker ps failing: treated as in use" bash -c 'set -o pipefail; . scripts/lib/build.sh; FAKE_FAIL=ps lem_foreign_running lem-rt /work/repo/web/tests-runtime 2>/dev/null'
# The runtime lock: held elsewhere, it is waited for at most WAIT seconds,
# then refused (not waited for forever); free, it is taken.
# -o: only flock itself holds it, so killing flock releases it.
flock -o -x /tmp/rt.lock sleep 60 &
holder=$!
sleep 1
start=$SECONDS
timeout 30 bash -c '. scripts/lib/build.sh; lem_take_lock /tmp/rt.lock 2 "a test holder" >/dev/null 2>&1'
code=$?
check "rt lock: held elsewhere, refused after its timeout (not hung)" test "$code" = 1 -a $((SECONDS - start)) -lt 20
kill "$holder" 2>/dev/null
wait "$holder" 2>/dev/null
check "rt lock: free, taken" timeout 10 bash -c '. scripts/lib/build.sh; lem_take_lock /tmp/rt.lock 2 "nobody" >/dev/null'

# The subnets in use (e2e.sh's pick_subnet): a network removed between the
# listing and its inspect is skipped; a failing listing, or a failing
# inspect of a network still there, fails.
fake_reset
printf 'n1\nn2\nn3\n' >"$FAKE/nets"
printf 'n1 172.30.40.0/24\nn3 10.0.0.0/8\n' >"$FAKE/net_subnets"
: >"$FAKE/nets_left"
subnets="$(bash -c '. scripts/lib/build.sh; lem_used_subnets' 2>/dev/null)"
check "subnets: a network gone since the listing is skipped, the rest read" \
  test "$subnets" = "$(printf '172.30.40.0/24\n10.0.0.0/8')"
printf 'n2\n' >"$FAKE/nets_left"
check "subnets: an inspect failing for a network still listed fails" bash -c '. scripts/lib/build.sh; ! lem_used_subnets >/dev/null 2>&1'
check "subnets: a failing listing fails" bash -c '. scripts/lib/build.sh; ! FAKE_FAIL=network_ls lem_used_subnets >/dev/null 2>&1'

# ---- 4. --stale picks only checkouts shown to be gone -----------------------
fake_reset
cat >"$FAKE/images" <<EOF
sha256:a1|$G/parent/wt|lem-e2e/control:dev-a1
sha256:a2|$G/nogit|lem-e2e/control:dev-a2
sha256:a3|$G/withgit|lem-e2e/control:dev-a3
sha256:a4|$G/locked/wt|lem-e2e/control:dev-a4
sha256:a5|$G/no-such-parent/wt|lem-e2e/control:dev-a5
EOF
printf 'sha256:a1\nsha256:a2\nsha256:a3\nsha256:a4\nsha256:a5\n' >"$FAKE/image_ids"
out="$(clean --stale --dry-run)"
tags="$(sed -n '/^image tags/,/^untagged/p' <<<"$out")"
if grep -q 'dev-a1' <<<"$tags" && grep -q 'dev-a2' <<<"$tags" && ! grep -q 'dev-a[345]' <<<"$tags" &&
  grep -A3 'cannot tell' <<<"$out" | grep -q "$G/locked/wt" && grep -A3 'cannot tell' <<<"$out" | grep -q "$G/no-such-parent/wt"; then
  ok "stale: picks the gone checkouts only, and lists those it cannot tell about"
else
  bad "stale: picks the gone checkouts only, and lists those it cannot tell about"
  echo "$out" >&2
fi
chmod 700 "$G/locked" "$G/pathlocked"

# ---- 5. --mine --force and another checkout's container in lem-rt ----------
fake_reset
cat >"$FAKE/ps" <<'EOF'
lem-rt-fakecp-1|exited|lem-rt|/work/repo/web/tests-runtime||runtime
lem-rt-dns-1|running|lem-rt|/other/checkout/web/tests-runtime||runtime
EOF
out="$(clean --mine --force --yes)"
code=$?
check "mine: another checkout running in a chosen project refuses, even with --force" \
  test "$code" -ne 0 -a "$(removals)" = 0

# ---- 6. the image record comes from the build -------------------------------
fake_reset
cat >"$FAKE/metadata" <<'EOF'
{
  "a-tmux": {
    "buildx.build.ref": "lem/lem0/x",
    "containerimage.config.digest": "sha256:cfg1",
    "containerimage.descriptor": {
      "mediaType": "application/vnd.oci.image.manifest.v1+json",
      "digest": "sha256:man1"
    },
    "containerimage.digest": "sha256:man1",
    "image.name": "docker.io/lem-e2e/machine:t"
  },
  "dns": {
    "containerimage.config.digest": "sha256:cfg2",
    "containerimage.digest": "sha256:man2",
    "image.name": "docker.io/lem-e2e/dns:t,docker.io/lem-e2e/dns:u"
  }
}
EOF
printf 'sha256:cfg1\nsha256:man2\n' >"$FAKE/digests"
printf 'lem-e2e/machine:t sha256:cfg1\nlem-e2e/dns:t sha256:man2\nlem-e2e/dns:u sha256:man2\n' >"$FAKE/tagmap"
rec="$(lem_compose_build docker compose -f x 2>/dev/null)"
check "build: IDs from the metadata (config digest, or manifest digest), every tag, in the short form compose uses" \
  test "$rec" = "$(printf 'lem-e2e/machine:t sha256:cfg1\nlem-e2e/dns:t sha256:man2\nlem-e2e/dns:u sha256:man2')"
printf 'lem-e2e/machine:t sha256:other\nlem-e2e/dns:t sha256:man2\nlem-e2e/dns:u sha256:man2\n' >"$FAKE/tagmap"
check "build: a tag moved right after the build fails it" bash -c '. scripts/lib/build.sh; ! lem_compose_build docker compose -f x >/dev/null 2>&1'
# The runner check: a container made from a moved tag fails the guard.
fake_reset
printf 'c1\n' >"$FAKE/ps_ids"
printf 'c1 /p-run lem-e2e/playwright:t sha256:old\n' >"$FAKE/containers"
printf 'lem-e2e/playwright:t sha256:new\n' >"$FAKE/tagmap"
check "guard: a runner of another image fails it" \
  bash -c '. scripts/lib/build.sh; ! lem_check_images "lem-e2e/playwright:t sha256:new" p 2>/dev/null'

# ---- the relay meter's coturn log: bounded by size (review relay-allowance-1 S-3) ----
# lem_rotate_coturn_log, as lem-selfcheck runs it every 5 minutes: over the
# bound, turn.log becomes turn.log.1 (the previous one goes) and coturn is
# told to reopen; under it, nothing moves. coturn is not running here.
R=/tmp/ht/coturn-log
mkdir -p "$R"
rot() { (LEM_COTURN_LOG_DIR="$R" && . deploy/bin/lem-common.sh && lem_running() { return 1; } && lem_rotate_coturn_log "$@"); }
head -c 3000000 /dev/zero >"$R/turn.log"
echo old >"$R/turn.log.1"
rot 5 >/dev/null
check "coturn log: under the size bound, left alone" test -s "$R/turn.log" -a "$(cat "$R/turn.log.1")" = old
rot 2 >/dev/null
check "coturn log: over the size bound, rotated (the previous turn.log.1 gone)" \
  test ! -e "$R/turn.log" -a "$(stat -c %s "$R/turn.log.1")" = 3000000

# ---- 8. scripts/check-terms.sh: Lem's vocabulary ---------------------------------------
# DIR mode over a planted tree (git here is the fake). The old word is
# built at run time, so this file never contains it.
T=/tmp/ht/terms
w="ag""ent"
W="Ag""ent"
terms() { mkdir -p "$T/$(dirname "$1")" && printf '%s\n' "$2" >>"$T/$1"; }
rm -rf "$T"
terms internal/cp/store/store.go "	created_$w TEXT NOT NULL"
terms docs/macos.md "the two Launch${W}s in gui/<uid>"
terms web/dashboard/pnpm-lock.yaml "  https-proxy-$w@7.0.6:"
printf 'x\0lem %s run\n' "$w" >"$T/binary.bin"
check "check-terms: the other meanings it allows, and a binary file, pass" bash scripts/check-terms.sh "$T"
terms cmd/lem/run.go "// lem $w run"
out="$(bash scripts/check-terms.sh "$T" 2>&1)"
check "check-terms: the engine's old name fails, naming the file and line" \
  bash -c '[ "$1" != 0 ] && grep -q "^cmd/lem/run.go:1: " <<<"$2"' _ "$?" "$out"
rm -f "$T/cmd/lem/run.go"
terms internal/cp/store/store.go "created_$w of the $w"
check "check-terms: an allowed spelling does not cover another on its line" \
  bash -c '! bash scripts/check-terms.sh "$1" 2>/dev/null' _ "$T"
rm -rf "$T"
terms internal/install/run.go "\"$(tr a-z A-Z <<<"$w")_LOG\""
check "check-terms: any case, inside any word, fails" bash -c '! bash scripts/check-terms.sh "$1" 2>/dev/null' _ "$T"

# ---- 9. the frames' domain: lem.env checks (review frame-domain-move-1 S3-2, S3-8) ----------
# LEM_ORIGIN_ACME_CNAME: lego's key may replace the whole TXT set at that
# name, so only a name kept for the challenge is taken.
cname() { # VALUE: lem_check_acme_cname's verdict, with the hosted names around it
  (LEM_NO_SYSLOG=1 && . deploy/bin/lem-common.sh && LEM_ENV=lem.env LEM_APP_HOST="${APP:-app.lem.gg}" \
    LEM_TURN_HOST=turn.lem.gg LEM_ORIGIN_SUFFIX=lemhost.app LEM_ORIGIN_ACME_CNAME="$1" && lem_check_acme_cname) 2>/dev/null
}
cname_refused() { ! cname "$1"; }
for v in "" lemhost-app.acme.lem.gg frames.acme.example.co.uk; do
  check "acme cname: \"$v\" taken" cname "$v"
done
for v in lem.gg _dmarc.lem.gg _acme-challenge.app.lem.gg s1._domainkey.lem.gg app.lem.gg turn.lem.gg \
  www.lem.gg x.acme.gg acme.lem.gg x.acme.lemhost.app _x.acme.lem.gg X.acme.lem.gg; do
  check "acme cname: \"$v\" refused" cname_refused "$v"
done
APP=app.acme.lem.gg check "acme cname: the dashboard's own name refused, even in the shape" cname_refused app.acme.lem.gg
# lem_cert_missing (lem-up's and lem-renew's certificate guard) fails
# closed on a host without openssl.
nossl() {
  (. deploy/bin/lem-common.sh && LEM_ROLE=cp LEM_APP_HOST=app.lem.gg LEM_ORIGIN_SUFFIX=lemhost.app &&
    PATH=/nonexistent && lem_cert_missing "-----BEGIN CERTIFICATE-----")
}
out="$(nossl)"
check "certificate guard: without openssl, not covered" bash -c '[ "$1" != 0 ] && [ "$2" = "cannot be checked: openssl is not installed on this host" ]' _ "$?" "$out"
# lem_stun_problem (lem-up's warning and the self-check's): the probe's exit
# 3 is a warning quoting its line and saying what breaks; any other exit
# (Docker, an image from before the probe) says nothing, and so does the
# TURN instance, which asks nothing. The probe is faked: EXIT and LINE.
stun() { # ROLE EXIT LINE
  (. deploy/bin/lem-common.sh && LEM_ROLE="$1" && LEM_TURN_HOST=turn.example.org &&
    LEM_COMPOSE=(bash -c 'printf "%s\n" "$2"; exit "$1"' _ "$2" "$3") && lem_stun_problem)
}
check "stun: no answer is a warning naming it and what breaks" bash -c '[ "$1" = "$2" ]' _ \
  "$(stun cp 3 'the name does not resolve')" \
  "STUN at turn.example.org:3478: the name does not resolve: no terminal or app can connect from outside the machine's own network. Run the relay at that name, or fix LEM_TURN_HOST (docs/operations/self-host.md, \"Relay and STUN\")"
check "stun: an answer says nothing" test -z "$(stun cp 0 '192.0.2.1:3478 answered: this host is 198.51.100.4:4242')"
check "stun: the probe not running (exit 1) says nothing" test -z "$(stun cp 1 'no configuration')"
check "stun: the TURN instance asks nothing" test -z "$(stun turn 3 'the name does not resolve')"
out="$(stun cp 3 $'no answer from 192.0.2.1\e[2J;x\nsecond line')"
check "stun: the probe's line, one, without control characters or ;" \
  bash -c '[[ "$1" == "STUN at turn.example.org:3478: no answer from 192.0.2.12Jx: no terminal"* ]]' _ "$out"

# ---- 10. the host guard: Claude Code's PreToolUse hook -----------------------------------
# Each line: the verdict (block: exit 2, allow: exit 0), then the command
# line as typed. HOME is /home/t here; the working directory /work/repo.
# A refusal is exit 2 with the guard's own reason (bash's own exit 2, a
# syntax error, says something else).
guard() {
  local err rc
  err="$(bash scripts/hooks/host-guard.sh --command "$1" 2>&1 >/dev/null)"
  rc=$?
  [ "$rc" != 2 ] || grep -q '^host-guard (scripts/hooks/host-guard.sh): refused: ' <<<"$err" || rc=99
  return "$rc"
}
export -f guard
guard_table() {
  local verdict cmd rc
  while read -r verdict cmd; do
    [ -z "$verdict" ] || [ "${verdict:0:1}" = '#' ] && continue
    guard "$cmd"
    rc=$?
    case "$verdict" in
      block) check "host guard refuses: $cmd" test "$rc" = 2 ;;
      allow) check "host guard allows: $cmd" test "$rc" = 0 ;;
    esac
  done
}
guard_table <<'EOF'
# Go and Node on the host, however started.
block go test ./...
block go build ./cmd/lem
block go vet ./...
block go run ./cmd/lem
block go install ./cmd/lem
block GOFLAGS=-mod=mod go test ./internal/...
block /usr/local/go/bin/go test ./...
block gofmt -l .
block cd web/dashboard && pnpm install
block npm ci
block npx playwright test
block yarn
block node --test
block tsc --noEmit
block playwright test
block sudo -u t go test ./...
block env -i PATH=/usr/bin go test ./...
block timeout 60 go test ./...
block nice -n 10 go build ./...
block bash -c 'go test ./...'
block sh -ec "pnpm exec tsc -b"
block eval "go vet ./..."
block git status; go test ./...
block true && node x.js
block false || npx tsc
block ls | xargs -0 gofmt -l
block find . -name '*.go' -exec gofmt -l {} +
block echo "$(go env GOPATH) $(go test ./...)"
block echo `npm --version`
block (cd web/dashboard; pnpm test)
block for f in a b; do go vet ./$f; done
block if go build ./...; then echo ok; fi
block command go test ./...
# Docker prunes that are not Lem's alone.
block docker system prune -af
block docker --context default system prune
block docker image prune -a
block docker image prune -a --filter label!=org.lem.harness
block docker container prune -f
block docker volume prune
block docker network prune
block docker builder prune -af
block docker buildx prune --all
# Bind mounts of $HOME, above it, or ~/.lem.
block docker run --rm -v $HOME:/h debian ls
block docker run --rm -v "$HOME/.lem:/data" debian ls
block docker run --rm -v ~/.lem/state:/s debian ls
block docker run --rm -v ~:/h debian ls
block docker run --rm --volume=/home/t:/h debian ls
block docker run --rm -v /home/t/:/h:ro debian ls
block docker run --rm -v /home:/h debian ls
block docker run --rm -v /:/host debian ls
block docker run --rm -v /home/t/dev/../.lem:/x debian ls
block docker run --rm --mount type=bind,source=/home/t,target=/h debian ls
block docker container run -v ${HOME}:/h debian
block docker create -v $HOME:/h debian
block docker compose run -v ~/:/h svc
block docker-compose run -v $HOME:/h svc
# What passes: the repo's scripts, builds, harness images, git, gh, and
# words that only look like a command.
allow scripts/go-test.sh -run TestFoo -v
allow scripts/e2e.sh
allow E2E_LANES=chromium scripts/e2e.sh
allow bash scripts/harness-test.sh
allow scripts/e2e-clean.sh --mine --yes
allow scripts/check-terms.sh && scripts/check-license-headers.sh
allow deploy/bin/lem-up
allow id="$(docker build -q --label org.lem.harness=dashboard -f web/dashboard/Dockerfile -t lem-dashboard:local .)" && docker run --rm --network none "$id"
allow docker run --rm --network none lem-dashboard:local pnpm exec vitest run
allow docker exec ctr go test ./...
allow docker image prune -f --filter label=org.lem.harness
allow docker image prune --filter=label=org.lem.harness.checkout=abc
allow docker buildx prune --builder lem -f
allow docker run --rm -v lemdata:/d debian ls
allow docker run --rm -v "$v:/d" debian ls
allow docker run --rm -v /home/t/dev/lem/out:/out debian ls
allow docker run --rm -v /tmp/x:/x debian ls
allow git commit -m "Run go test in containers; pnpm install never on the host"
allow git log --grep 'npm'
allow gh pr create --title t --body "never run node on the host"
allow grep -rn "go test" docs
allow rg 'pnpm|npx' web
allow echo go build
allow command -v node
allow which pnpm
allow go version
allow go env GOPATH
allow docker ps
allow ls # go test ./...
allow df -h /
EOF
# Heredoc bodies are data, also inside $(...) in a quoted argument, and a
# lone ")" in the body does not end the substitution.
check "host guard allows: a commit message from a heredoc" guard "$(printf '%s\n' \
  'git commit -m "$(cat <<'"'"'EOF'"'"'' 'Keep go test in containers' '' '1) node, pnpm: containers only' \
  'go test ./... is scripts/go-test.sh' 'EOF' ')"')"
check "host guard allows: a file written from a heredoc" guard "$(printf '%s\n' "cat <<'EOF' >/tmp/x" 'go test ./...' 'npm ci' 'EOF')"
check "host guard refuses: a command after the heredoc" bash -c 'guard "$1"; [ $? = 2 ]' _ "$(printf '%s\n' "cat <<EOF >/tmp/x" 'text' 'EOF' 'go vet ./...')"
check "host guard refuses: a second line" bash -c 'guard "$1"; [ $? = 2 ]' _ "$(printf '%s\n' 'ls' 'pnpm install')"

# The hook's input: JSON on stdin, the command at tool_input.command, the
# working directory at cwd (relative bind sources resolve against it).
hook() { printf '%s' "$1" | bash scripts/hooks/host-guard.sh 2>"$T/err"; }
export T=/tmp/ht/guard
export -f hook
mkdir -p "$T"
hook '{"session_id":"s","cwd":"/work/repo","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"go test ./...","description":"Run the tests"}}'
check "host guard hook: refuses with exit 2 and says what to run instead" \
  bash -c '[ "$1" = 2 ] && grep -q "scripts/go-test.sh" "$2"' _ "$?" "$T/err"
check "host guard hook: an escaped quote stays inside the string" \
  hook '{"tool_name":"Bash","tool_input":{"command":"git commit -m \"go test \\\"x\\\"\"","description":"d"}}'
check "host guard hook: a key-like text in another member is not the command" \
  hook '{"tool_name":"Bash","tool_input":{"description":"\"command\":\"go test\"","command":"ls"}}'
check "host guard hook: \\n in the string is a new line" \
  bash -c 'hook "$1"; [ $? = 2 ]' _ '{"tool_name":"Bash","tool_input":{"command":"ls\ngo vet ./..."}}'
check "host guard hook: \\u escapes decode" \
  bash -c 'hook "$1"; [ $? = 2 ]' _ '{"tool_name":"Bash","tool_input":{"command":"\u0067o test ./..."}}'
check "host guard hook: a relative bind source resolves against cwd (home: refused)" \
  bash -c 'hook "$1"; [ $? = 2 ]' _ '{"cwd":"/home/t","tool_name":"Bash","tool_input":{"command":"docker run -v .:/w debian"}}'
check "host guard hook: a relative bind source resolves against cwd (below home: allowed)" \
  hook '{"cwd":"/home/t/dev","tool_name":"Bash","tool_input":{"command":"docker run -v .:/w debian"}}'
check "host guard hook: no command, nothing to refuse" hook '{"tool_name":"Bash","tool_input":{}}'

# Wired: .claude/settings.json runs this script on every Bash call.
check "host guard: .claude/settings.json runs it before Bash" bash -c '
  test -x scripts/hooks/host-guard.sh &&
  tr -d " \n" <.claude/settings.json | grep -qF "\"PreToolUse\":[{\"matcher\":\"Bash\",\"hooks\":[{\"type\":\"command\",\"command\":\"\\\"\$CLAUDE_PROJECT_DIR\\\"/scripts/hooks/host-guard.sh\""'

# ---- 11. the patch-ledger check --------------------------------------------------------
# A scratch repository with real git (the fake one is first on PATH).
L=/tmp/ht/ledger
rm -rf "$L"
mkdir -p "$L/scripts" "$L/third_party/bitbang" "$L/docs/fork"
cp scripts/check-patch-ledger.sh "$L/scripts/"
lgit() { (cd "$L" && PATH=/usr/bin:/bin git -c user.name=t -c user.email=t@example.invalid "$@") >/dev/null 2>&1; }
ledger() { (cd "$L" && PATH=/usr/bin:/bin bash scripts/check-patch-ledger.sh "$@") 2>&1; }
export L
export -f ledger
printf '%s\n' imported.go gone.go >"$L/third_party/bitbang/imported-paths.txt"
echo a >"$L/imported.go"
echo a >"$L/gone.go"
echo a >"$L/lem.go"
echo ledger >"$L/docs/fork/UPSTREAM.md"
lgit init -q -b main && lgit add -A && lgit commit -q -m base && lgit tag base
echo b >"$L/lem.go"
check "patch ledger: a Lem file changed, no entry needed" ledger base
echo b >"$L/imported.go"
out="$(ledger base)"
check "patch ledger: an imported file changed (uncommitted) without the ledger fails, naming it" \
  bash -c '[ "$1" != 0 ] && grep -q "^  imported.go$" <<<"$2"' _ "$?" "$out"
lgit commit -q -am change
check "patch ledger: committed, still fails" bash -c '! ledger base >/dev/null'
echo entry >>"$L/docs/fork/UPSTREAM.md"
lgit commit -q -am entry
check "patch ledger: with the ledger changed in the range, passes" ledger base
lgit checkout -q -b drop base
rm "$L/gone.go"
echo imported.go >"$L/third_party/bitbang/imported-paths.txt"
lgit commit -q -am drop
out="$(ledger base)"
check "patch ledger: an import removed (and unlisted) without the ledger fails" \
  bash -c '[ "$1" != 0 ] && grep -q "^  gone.go$" <<<"$2"' _ "$?" "$out"
check "patch ledger: no base fails, never passes by default" bash -c '! ledger nosuchrev >/dev/null'
check "patch ledger: no origin/main to merge with fails" bash -c '! ledger >/dev/null'

# ---- 12. licence headers: an imported file keeps its own ---------------------------------
not() { ! "$@"; }
H=/tmp/ht/headers
rm -rf "$H"
mkdir -p "$H/scripts" "$H/third_party/bitbang"
cp scripts/check-license-headers.sh "$H/scripts/"
hgit() { (cd "$H" && PATH=/usr/bin:/bin git "$@") >/dev/null 2>&1; }
headers() { (cd "$H" && PATH=/usr/bin:/bin bash scripts/check-license-headers.sh) >/dev/null 2>&1; }
echo up.go >"$H/third_party/bitbang/imported-paths.txt"
printf '// Copyright (c) upstream, MIT\npackage up\n' >"$H/up.go"
printf '// SPDX-License-Identifier: AGPL-3.0-or-later\npackage lem\n' >"$H/lem.go"
hgit init -q && hgit add -A
check "license headers: Lem's file with it, the imported one without, pass" headers
printf '// SPDX-License-Identifier: AGPL-3.0-or-later\npackage up\n' >"$H/up.go"
check "license headers: an AGPL header on an imported file fails" not headers
printf 'package lem\n' >"$H/lem.go"
printf '// Copyright (c) upstream, MIT\npackage up\n' >"$H/up.go"
check "license headers: a Lem file without it fails" not headers

# ---- 13. scripts/ci-paths.sh fails closed (review pr-280 S1-2) ----------------
# plan PATH...: the true keys for a change of those paths, sorted, one line.
CP=/tmp/cp
mkdir -p "$CP"
plan() {
  printf '%s\n' "$@" >"$CP/files"
  bash scripts/ci-paths.sh --files "$CP/files" | sed -n 's/=true$//p' | sort | tr '\n' ' '
}
EVERYTHING="$(CI_FULL=1 bash scripts/ci-paths.sh | sed -n 's/=true$//p' | sort | tr '\n' ' ')"
is_all() { [ "$(plan "$@")" = "$EVERYTHING" ]; }
has() { # key, then paths: the plan for them holds key
  local k="$1"
  shift
  [[ " $(plan "$@") " == *" $k "* ]]
}
lacks() { ! has "$@"; }
check "ci-paths: everything includes full and plan_ok" bash -c '[[ " $1 " == *" full "* && " $1 " == *" plan_ok "* ]]' _ "$EVERYTHING"
check "ci-paths: an unknown top-level path runs everything" is_all newdir/file.txt
check "ci-paths: a Go file outside the known roots runs everything" is_all pkg/new/thing.go
check "ci-paths: a workflow edit runs everything" is_all .github/workflows/plan.yml
check "ci-paths: runtime-e2e.yml alone runs everything, Chromium included" is_all .github/workflows/runtime-e2e.yml
check "ci-paths: an issue template runs everything (all of .github/)" is_all .github/ISSUE_TEMPLATE/bug_report.yml
check "ci-paths: ci-paths.sh itself runs everything" is_all scripts/ci-paths.sh
check "ci-paths: gate.sh runs everything" is_all scripts/gate.sh
check "ci-paths: scripts/lib runs everything" is_all scripts/lib/build.sh
check "ci-paths: a harness script runs everything" is_all scripts/runtime-e2e.sh
check "ci-paths: the harness tests run everything" is_all scripts/test/harness-test.sh
check "ci-paths: a doc-only change runs nothing" bash -c '[ "$1" = "plan_ok " ]' _ "$(plan docs/adr/0001-x.md CONTRIBUTING.md docs/assets/lem-black.svg)"
check "ci-paths: README.md runs Go (the release key test reads it)" has go README.md
check "ci-paths: docs/protocol runs Go (the schema test reads it)" has go docs/protocol/messages.md
check "ci-paths: THIRD_PARTY_NOTICES.md (shipped in every tarball) runs the bundle" has bundle THIRD_PARTY_NOTICES.md
check "ci-paths: THIRD_PARTY_NOTICES.md runs the installers" has installer THIRD_PARTY_NOTICES.md
check "ci-paths: THIRD_PARTY_NOTICES.md runs the macOS installer" has macos_installer THIRD_PARTY_NOTICES.md
check "ci-paths: LICENSE runs the installers" has installer LICENSE
check "ci-paths: a release script runs the installers and the release pipeline" has installer scripts/release-build.sh
check "ci-paths: scripts/release/ runs the macOS installer" has macos_installer scripts/release/package.sh
check "ci-paths: docker/release* runs the installers" has installer docker/release-test.Dockerfile
check "ci-paths: the control plane gets its e2e set" has e2e_cp internal/cp/auth/auth.go
check "ci-paths: the control plane gets -race on its packages" has go_race_cp cmd/lem-control/main.go
check "ci-paths: the control plane alone: no WebKit/Firefox e2e" lacks e2e_full internal/cp/store/store.go
check "ci-paths: the control plane alone: no smoke lane (its set is bigger)" lacks e2e internal/cp/store/store.go
check "ci-paths: a dashboard page: the smoke lane, not the full tier" bash -c '[ "$1" = "dashboard e2e plan_ok runtime " ]' _ "$(plan web/dashboard/src/components/MachineView.tsx)"
for f in web/dashboard/package.json web/dashboard/pnpm-lock.yaml web/dashboard/tab.html web/dashboard/index.html \
  web/dashboard/vite.tab.config.ts web/dashboard/src/lib/root-lock.ts web/dashboard/src/lib/open-resource.ts \
  web/dashboard/src/components/dialogs/AddApp.tsx internal/control/web/term.js; do
  check "ci-paths: $f runs WebKit and Firefox" has runtime_full "$f"
done
for k in go_full e2e_full installer macos bundle; do
  check "ci-paths: the engine runs $k" has "$k" cmd/lem/main.go
done
check "ci-paths: an engine change is not 'full'" lacks full cmd/lem/main.go
for f in .claude/settings.json scripts/hooks/host-guard.sh scripts/check-patch-ledger.sh scripts/check-terms.sh; do
  check "ci-paths: $f runs the harness tests alone" bash -c '[ "$1" = "harness plan_ok " ]' _ "$(plan "$f")"
done
check "ci-paths: a check script beside Go code: go runs the harness tests, no job of its own" \
  bash -c '[[ " $1 " == *" go "* && " $1 " != *" harness "* ]]' _ "$(plan scripts/check-terms.sh internal/cp/auth/auth.go)"
check "ci-paths: a check script beside an unknown path still runs everything" is_all scripts/check-terms.sh newdir/x
for k in go installer; do
  check "ci-paths: lem-release.pub runs $k (and so the release pipeline)" has "$k" lem-release.pub
done
for f in web/dashboard/src/components/sharing/ShareDialog.tsx web/dashboard/src/admin/App.tsx \
  web/dashboard/src/tab/main.tsx web/dashboard/admin.html; do
  check "ci-paths: $f gets the control plane's e2e set" has e2e_cp "$f"
done
check "ci-paths: the dashboard's sharing code needs no -race pass" lacks go_race_cp web/dashboard/src/components/sharing/ShareDialog.tsx
check "ci-paths: the frame runtime needs no -race pass" lacks go_race_cp internal/control/web/term.js
# The deploy scripts staging and lem-promote run are tested here
# (scripts/test/staging-test.sh): go runs these tests, and the bundle.
for f in deploy/bin/lem-staging-pull deploy/bin/lem-promote deploy/bin/lem-deploy.sh deploy/bin/lem-green; do
  check "ci-paths: $f runs the harness tests (in go)" has go "$f"
  check "ci-paths: $f runs the bundle" has bundle "$f"
done
check "ci-paths: the staging tests run everything" is_all scripts/test/staging-test.sh
check "ci-paths: publish-main.yml runs everything" is_all .github/workflows/publish-main.yml
# A rename lists both paths (--no-renames), in a real repository.
G=/tmp/cp-git
gitr() { /usr/bin/git -C "$G" -c user.name=t -c user.email=t@example.invalid "$@" >/dev/null; }
mkdir -p "$G/internal/cp/x" "$G/docs"
gitr init -q
echo 'package x' >"$G/internal/cp/x/x.go"
echo '# notes' >"$G/docs/notes.md"
gitr add -A && gitr commit -q -m base
gitr mv internal/cp/x/x.go docs/x.md
gitr commit -q -m 'move out of internal/'
rename_plan() { (cd "$G" && PATH=/usr/bin:/bin bash /work/repo/scripts/ci-paths.sh HEAD^ HEAD) | sed -n 's/=true$//p' | sort | tr '\n' ' '; }
check "ci-paths: a rename out of internal/ (into an inert path) still runs Go and the control plane's set" \
  bash -c '[[ " $1 " == *" e2e_cp "* && " $1 " == *" go "* ]]' _ "$(rename_plan)"
gitr mv docs/notes.md attic.txt
gitr commit -q -m 'rename to an unknown path'
check "ci-paths: a rename to an unknown path runs everything" bash -c '[ "$1" = "$2" ]' _ "$(rename_plan)" "$EVERYTHING"
# A broken diff (an unknown base) fails the plan: no plan_ok.
check "ci-paths: an unknown base fails, with no plan" bash -c '! (cd "$1" && PATH=/usr/bin:/bin bash /work/repo/scripts/ci-paths.sh no-such-base HEAD 2>/dev/null | grep -q plan_ok)' _ "$G"

# ---- 14. scripts/gate.sh: Ctrl-C stops every check and its teardown runs (S2-5)
# A fake check (gate.sh's test seam): it starts a "harness" child that
# ignores TERM, as compose would outlive a signal to its parent alone, and
# on TERM tears it down (KILL) and records it.
GT=/tmp/gt
mkdir -p "$GT"
cat >"$GT/check" <<'EOF'
#!/usr/bin/env bash
bash -c 'trap "" TERM; exec sleep 300' &
child=$!
echo "$child" >"/tmp/gt/child-$1"
trap 'kill -KILL "$child"; echo torn-down >"/tmp/gt/cleaned-$1"; exit 143' TERM
echo started >"/tmp/gt/started-$1"
wait
EOF
chmod +x "$GT/check"
set -m # so the backgrounded gate.sh takes SIGINT, as one in a terminal does
GATE_TEST_CHECK="$GT/check" GATE_LOGS="$GT/logs" bash scripts/gate.sh --all >"$GT/gate.log" 2>&1 &
gp=$!
set +m
n=0
until [ "$(ls "$GT"/started-* 2>/dev/null | wc -l)" -ge 4 ] || [ "$n" -ge 100 ]; do sleep 0.1; n=$((n + 1)); done
check "gate: four checks started (dashboard go runtime e2e_cp)" test "$(ls "$GT"/started-* 2>/dev/null | wc -l)" = 4
kill -INT "$gp"
n=0
while kill -0 "$gp" 2>/dev/null && [ "$n" -lt 100 ]; do sleep 0.1; n=$((n + 1)); done
check "gate: Ctrl-C ends it" bash -c '! kill -0 "$1" 2>/dev/null' _ "$gp"
check "gate: every check got the stop and ran its teardown before gate.sh exited" test "$(ls "$GT"/cleaned-* 2>/dev/null | wc -l)" = 4
alive=0
for f in "$GT"/child-*; do kill -0 "$(cat "$f")" 2>/dev/null && alive=$((alive + 1)); done
check "gate: nothing a check started is left running" test "$alive" = 0
check "gate: it says it stopped" grep -q 'gate: stopped' "$GT/gate.log"

# ---- 15. scripts/e2e.sh's shards drop nothing (review pr-280 verification) -----
# deal, deal_check and spec_list, from the script itself.
eval "$(sed -n '/^deal() {/,/^}/p; /^deal_check() {/,/^}/p; /^spec_list() {/,/^}/p' scripts/e2e.sh)"
ITEMS="$(printf 'T%02d\n' $(seq 1 41))"
W="T01=332 T02=316 T03=180 T04=77"
dealt() { deal_check "$1" "$W" <<<"$ITEMS"; }
not_dealt() { ! dealt "$@" 2>/dev/null; }
for n in 1 2 3 4 7 41; do
  check "e2e shards: $n shards of 41 items hold each exactly once" dealt "$n"
done
check "e2e shards: more shards than items fails" not_dealt 42
# Planted: a deal that loses an item, then one that repeats one.
eval "real_$(declare -f deal)"
deal() { real_deal "$@" | grep -vx T41; }
check "e2e shards: a deal that drops an item fails the check" not_dealt 3
deal() { real_deal "$@"; [ "$1" != 2 ] || echo T01; }
check "e2e shards: a deal that repeats an item fails the check" not_dealt 3
eval "$(declare -f real_deal | sed '1s/^real_//')"
SL=/tmp/sl
mkdir -p "$SL"
{
  echo 'Listing tests:'
  echo '  [chromium] › admin.spec.ts:140:1 › every admin page loads'
  echo '  [chromium] › admin.spec.ts:260:1 › the public listener serves no admin path'
  echo '  [chromium] › own-tabs.spec.ts:10:1 › OT-E01 a terminal in its own tab'
  echo 'Total: 3 tests in 2 files'
} >"$SL/good"
check "e2e shards: Playwright's list read whole" bash -c '[ "$1" = "admin own-tabs " ]' _ "$(spec_list "$SL/good" | tr '\n' ' ')"
unread() { ! spec_list "$1" >/dev/null 2>&1; }
sed 's#own-tabs.spec.ts#tabs/own.spec.ts#' "$SL/good" >"$SL/subdir"
check "e2e shards: a listed file the script cannot read fails, not dropped" unread "$SL/subdir"
sed '/:260:/d' "$SL/good" >"$SL/short"
check "e2e shards: fewer tests read than Playwright's Total fails" unread "$SL/short"
grep -v '^Total' "$SL/good" >"$SL/nototal"
check "e2e shards: a list with no Total line fails" unread "$SL/nototal"

# ---- 16. main reuses a pull request's suite only on proof (scripts/ci-reuse.sh, review pr-289) ----
# A fake gh answers each API path (its last argument) from a file; a missing
# one is an API error. --paginate's pages are JSON documents one after
# another in the file. The base scenario: pull request #7 (fix/x, head H)
# merged into main as commit S (tree T, first parent P); gate.yml run 101 on
# H is bound by GitHub's record (referenced_workflows at refs/pull/7/merge,
# sha M; M has tree T and parents P, H; P is on main), ran every full-tier
# suite (the job names of a real full run, 48436732541) and recorded T.
CR=/tmp/cr
CRF="$CR/fix"
mkdir -p "$CR/bin"
cat >"$CR/bin/gh" <<'EOF'
#!/usr/bin/env bash
[ "$1" = api ] || exit 1
f="$CRF/$(printf '%s' "${!#}" | tr '/?&=' '____')"
[ -f "$f" ] && exec cat "$f"
echo "gh: Not Found (HTTP 404): ${!#}" >&2
exit 1
EOF
chmod +x "$CR/bin/gh"
export CRF
CR_REPO=lem-app/lem
CR_SHA=1111111111111111111111111111111111111111
CR_TREE=2222222222222222222222222222222222222222
CR_HEAD=3333333333333333333333333333333333333333
CR_OTHER=4444444444444444444444444444444444444444
CR_P=5555555555555555555555555555555555555555
CR_M=6666666666666666666666666666666666666666
CR_X=7777777777777777777777777777777777777777
CR_M2=8888888888888888888888888888888888888888
fxp() { printf '%s' "$1" | tr '/?&=' '____'; }
fx() { printf '%s\n' "$2" >"$CRF/$(fxp "$1")"; }
cr_pulls() { # [head repo] [merge commit]
  fx "repos/$CR_REPO/commits/$CR_SHA/pulls" "[{\"number\":7,\"merged_at\":\"2026-12-09T00:00:00Z\",\"merge_commit_sha\":\"${2:-$CR_SHA}\",\"base\":{\"ref\":\"main\"},\"head\":{\"sha\":\"$CR_HEAD\",\"ref\":\"fix/x\",\"repo\":{\"full_name\":\"${1:-$CR_REPO}\"}}}]"
}
cr_siblings() { fx "repos/$CR_REPO/pulls?head=lem-app:fix/x&state=all&per_page=100" "[$(for n in "$@"; do printf '{"number":%s},' "$n"; done | sed 's/,$//')]"; }
cr_files() { fx "repos/$CR_REPO/compare/$CR_P...$CR_SHA" "{\"files\":[$(for f in "$@"; do printf '{"filename":"%s"},' "$f"; done | sed 's/,$//')]}"; }
cr_run() { # id conclusion [head sha] [path] [head branch] [head repo] [status]
  printf '{"id":%s,"path":"%s","event":"pull_request","head_sha":"%s","head_branch":"%s","head_repository":{"full_name":"%s"},"status":"%s","conclusion":"%s","created_at":"2026-12-09T00:0%s:00Z"}' \
    "$1" "${4:-.github/workflows/gate.yml}" "${3:-$CR_HEAD}" "${5:-fix/x}" "${6:-$CR_REPO}" "${7:-completed}" "$2" "$(($1 % 10))"
}
cr_runs() { fx "repos/$CR_REPO/actions/workflows/gate.yml/runs?head_sha=$CR_HEAD&event=pull_request&per_page=100" "{\"workflow_runs\":[$(IFS=,; echo "$*")]}"; }
cr_refs() { # id conclusion, then "ref sha" pairs: the run object with its referenced_workflows
  local id="$1" c="$2" w=() e
  shift 2
  for e in "$@"; do w+=("{\"path\":\"lem-app/lem/.github/workflows/go.yml@${e#* }\",\"ref\":\"${e%% *}\",\"sha\":\"${e#* }\"}"); done
  fx "repos/$CR_REPO/actions/runs/$id" "{\"id\":$id,\"conclusion\":\"$c\",\"referenced_workflows\":[$(IFS=,; echo "${w[*]}")]}"
}
cr_merge() { fx "repos/$CR_REPO/git/commits/$1" "{\"sha\":\"$1\",\"tree\":{\"sha\":\"$2\"},\"parents\":[{\"sha\":\"$3\"},{\"sha\":\"$4\"}]}"; }
cr_onmain() { fx "repos/$CR_REPO/compare/$1...main" "{\"status\":\"$2\"}"; }
cr_tree() { fx "repos/$CR_REPO/actions/runs/$1/artifacts?per_page=100" "{\"artifacts\":[$(for t in "${@:2}"; do printf '{"name":"gate-tested-tree-%s"},' "$t"; done | sed 's/,$//')]}"; }
CR_FULL='plan;license-headers;go (gate);gate;runtime (chromium 1/4);runtime (chromium 2/4);runtime (chromium 3/4);runtime (chromium 4/4);runtime-full / runtime-e2e (webkit 1/2);runtime-full / runtime-e2e (webkit 2/2);runtime-full / runtime-e2e (firefox 1/2);runtime-full / runtime-e2e (firefox 2/2);go-full / go;go-full / go (tmux 3.8);go-full / go (tmux 3.2a);bundle / bundle (part 1);bundle / bundle (part 2);installer / installer (debian12);installer / installer (ubuntu2204);installer / installer (alma9);installer / release pipeline;macos / darwin unit tests (macos-15 arm64);macos-installer / test releases with the darwin tarball (ubuntu);macos-installer / install, both LaunchAgents, uninstall (macos-15 arm64);'"macos-installer / curl | sh, update over HTTPS, rollback, uninstall (macos-15 arm64, release-verify's steps)"
CR_GATEONLY='plan;license-headers;go (gate);gate;runtime (chromium 1/4);runtime (chromium 2/4);runtime (chromium 3/4);runtime (chromium 4/4)'
cr_jobs() { # id, the green job names joined by ';' (the others skipped), [all job names]
  local green="$2" j c
  fx "repos/$CR_REPO/actions/runs/$1/jobs?filter=latest&per_page=100" "$(
    IFS=';' read -ra all <<<"${3:-$CR_FULL}"
    for j in "${all[@]}"; do
      c=skipped
      [[ ";$green;" == *";$j;"* ]] && c=success
      jq -n --arg n "$j" --arg c "$c" '{name: $n, conclusion: $c}'
    done | jq -s '{jobs: .}')"
}
cr_run_bound() { # id conclusion: a run on the base scenario's merge M, every suite green
  cr_refs "$1" "$2" "refs/pull/7/merge $CR_M" "refs/pull/7/merge $CR_M"
  cr_tree "$1" "$CR_TREE"
  cr_jobs "$1" "$CR_FULL"
}
cr_base() {
  rm -rf "$CRF" && mkdir -p "$CRF"
  fx "repos/$CR_REPO/git/commits/$CR_SHA" "{\"sha\":\"$CR_SHA\",\"tree\":{\"sha\":\"$CR_TREE\"},\"parents\":[{\"sha\":\"$CR_P\"},{\"sha\":\"$CR_HEAD\"}]}"
  cr_pulls
  cr_siblings 7
  cr_files internal/cp/x.go web/dashboard/src/a.tsx
  cr_runs "$(cr_run 101 success)"
  cr_merge "$CR_M" "$CR_TREE" "$CR_P" "$CR_HEAD"
  cr_onmain "$CR_P" ahead
  cr_run_bound 101 success
}
CR_SCRIPT=scripts/ci-reuse.sh
reuse() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash "$CR_SCRIPT" "$1" "${2:-$CR_SHA}" 2>/dev/null; }
proven() { reuse "$@" | grep -x 'proven=true' >/dev/null; }  # no -q: an early exit would cut the script's output (SIGPIPE, a flake)
unproven() { local o; o="$(reuse "$@")" && grep -qx 'proven=false' <<<"$o" && ! grep -q '^run=' <<<"$o"; }
# without CHECK: the script with that check's line taken out proves the
# scenario set up now (each forged case passes once its check is gone).
without() {
  local n="$1"
  grep -q "# check:$n\$" scripts/ci-reuse.sh || return 1
  sed -E "s/^([[:space:]]*).*# check:$n\$/\1: # check:$n (taken out)/" scripts/ci-reuse.sh >"$CR/mutant.sh"
  CR_SCRIPT="$CR/mutant.sh" proven go
}
secure() { # name, check, then the scenario's setup command: refused with the check, proven without it
  local name="$1" chk="$2"
  shift 2
  cr_base
  "$@"
  check "SECURE: ci-reuse: $name: runs" unproven go
  check "ci-reuse: ... and with check:$chk taken out it would be reused" without "$chk"
}
CR_SUITES="runtime go bundle installer macos macos_installer"

cr_base
for s in $CR_SUITES; do
  check "ci-reuse: the run tested main's merge of this head, tree equal: $s reused" proven "$s"
done
names() { [ "$(reuse go | grep -E '^(pr|run|tree)=' | tr '\n' ' ')" = "pr=7 run=101 tree=$CR_TREE " ]; }
check "ci-reuse: the proof names the run, the pull request and the tree" names
# Main moved between the run and the merge (as for #280: its run tested a
# merge onto 2e1ed31, it was merged onto bc4d3b1): another tree.
cr_merge "$CR_M" "$CR_OTHER" "$CR_P" "$CR_HEAD"
cr_tree 101 "$CR_OTHER"
for s in $CR_SUITES; do check "ci-reuse: main moved (the run tested another tree): $s runs" unproven "$s"; done

# Forged evidence (review pr-289 S1.1): a gate.yml of another base, or a
# record that is not GitHub's binding of this run to main's merge.
fork_pr() { cr_pulls octo/lem; }
secure "a fork's pull request" same-repo fork_pr
other_base_pr() { cr_siblings 7 8; } # 8: closed, from fix/x into another base; its run plants refs/pull/7/merge
secure "another pull request (closed, another base) from the same head branch" one-pr-from-head other_base_pr
second_pr() { cr_siblings 9 7; }
secure "two open pull requests from one head branch" one-pr-from-head second_pr
retargeted() { # the run tested #7's merge when #7 was into another base: M2's first parent X is not on main
  cr_refs 101 success "refs/pull/7/merge $CR_M2"
  cr_merge "$CR_M2" "$CR_TREE" "$CR_X" "$CR_HEAD"
  cr_onmain "$CR_X" diverged
}
secure "a run on a merge onto another base (a retargeted pull request)" base-on-main retargeted
other_ref() { cr_refs 101 success "refs/pull/8/merge $CR_M"; }
secure "the artifact names the tree, but the run's workflows are another pull request's" this-pr other_ref
two_shas() { cr_refs 101 success "refs/pull/7/merge $CR_M" "refs/pull/7/merge $CR_M2"; cr_merge "$CR_M2" "$CR_TREE" "$CR_P" "$CR_HEAD"; }
secure "the run's workflows from two commits" one-merge-commit two_shas
lying_artifact() { cr_merge "$CR_M" "$CR_OTHER" "$CR_P" "$CR_HEAD"; } # the artifact still says T
secure "the artifact names the tree, the merge the run checked out has another" merge-tree lying_artifact
other_head() { cr_merge "$CR_M" "$CR_TREE" "$CR_P" "$CR_OTHER"; }
secure "the run's merge is not of this head" merge-head other_head
two_trees() { cr_tree 101 "$CR_TREE" "$CR_OTHER"; }
secure "two tested-tree artifacts in one run" artifact two_trees
ci_change() { cr_files internal/cp/x.go .github/workflows/go.yml; }
secure "a merge that changes .github/" not-ci ci_change
script_change() { cr_files scripts/go-test.sh; }
secure "a merge that changes scripts/" not-ci script_change
cr_base
cr_refs 101 success
check "SECURE: ci-reuse: a run with no referenced workflows (no record of what it ran): runs" unproven go
cr_base
rm "$CRF/$(fxp "repos/$CR_REPO/actions/runs/101/artifacts?per_page=100")"
check "SECURE: ci-reuse: a run that recorded no tested tree: runs" unproven go
cr_base
cr_runs "$(cr_run 101 success "$CR_HEAD" .github/workflows/gate.yml fix/x octo/lem)"
check "SECURE: ci-reuse: a run whose head repository is a fork: runs" unproven go
cr_runs "$(cr_run 101 success "$CR_HEAD" .github/workflows/gate.yml other/branch)"
check "SECURE: ci-reuse: a run from another head branch: runs" unproven go
cr_runs "$(cr_run 101 success "$CR_OTHER")"
check "ci-reuse: a run on an earlier head of the pull request proves nothing" unproven go
cr_runs "$(cr_run 101 success "$CR_HEAD" .github/workflows/other.yml)"
check "ci-reuse: a run of another workflow proves nothing" unproven go

# The newest bound run decides (S2.1).
cr_base
cr_refs 101 cancelled "refs/pull/7/merge $CR_M"
check "ci-reuse: the gate run was cancelled: runs" unproven go
cr_refs 101 failure "refs/pull/7/merge $CR_M"
check "ci-reuse: the gate run failed: runs" unproven go
cr_base
cr_runs "$(cr_run 102 failure)" "$(cr_run 101 success)"
cr_run_bound 102 failure
check "ci-reuse: a later run on the same tree failed, an earlier one passed: runs" unproven go
cr_base
cr_runs "$(cr_run 102 success)" "$(cr_run 101 success)"
cr_refs 102 success "refs/pull/7/merge $CR_M"
cr_jobs 102 '' 'plan;license-headers'
check "SECURE: ci-reuse: a later bound run with no gate job is not passed over: runs" unproven go
# A later run still going (review pr-289 V3.4): its record may not be
# written yet, so it is not passed over as unbound.
running() { cr_runs "$(cr_run 102 '' "$CR_HEAD" .github/workflows/gate.yml fix/x "$CR_REPO" in_progress)" "$(cr_run 101 success)"; cr_refs 102 ''; }
secure "a later run on the head still going" running running
queued() { cr_runs "$(cr_run 102 '' "$CR_HEAD" .github/workflows/gate.yml fix/x "$CR_REPO" queued)" "$(cr_run 101 success)"; cr_refs 102 ''; }
secure "a later run on the head queued" running queued
cr_base
cr_runs "$(cr_run 102 success)" "$(cr_run 101 success)"
cr_refs 102 success "refs/pull/7/merge $CR_M2"
cr_merge "$CR_M2" "$CR_OTHER" "$CR_OTHER" "$CR_HEAD"
cr_run_bound 101 success
cr_refs 101 success "refs/pull/7/merge $CR_M"
check "ci-reuse: a later run on another tree (main moved, then back) is passed over" proven go

# The suite's own jobs.
cr_base
cr_jobs 101 "$CR_GATEONLY"
for s in $CR_SUITES; do check "ci-reuse: the pull request ran the gate only: $s runs" unproven "$s"; done
cr_jobs 101 "${CR_FULL/;macos \/ darwin unit tests (macos-15 arm64)/}"
check "ci-reuse: a suite the plan left out runs (macos)" unproven macos
check "ci-reuse: ... and the suites it asked for are reused" proven bundle
cr_jobs 101 "$CR_FULL" "${CR_FULL/;go-full \/ go (tmux 3.8)/}"
check "ci-reuse: a job of the suite absent from the run (not skipped): runs" unproven go
cr_jobs 101 "${CR_FULL/;gate;/;}"
check "ci-reuse: the run's gate job not green: runs" unproven go
cr_base
# Past 100 jobs: --paginate's second page holds the suite.
f="$CRF/$(fxp "repos/$CR_REPO/actions/runs/101/jobs?filter=latest&per_page=100")"
jq -c '{jobs: .jobs[0:10]}' "$f" >"$f.1" && jq -c '{jobs: .jobs[10:]}' "$f" >"$f.2" && cat "$f.1" "$f.2" >"$f" && rm "$f.1" "$f.2"
check "ci-reuse: the jobs on two pages (--paginate): reused" proven go

# No pull request, API errors, usage.
cr_base
cr_pulls "$CR_REPO" "$CR_OTHER"
check "ci-reuse: a commit that merged no pull request (a direct push): runs" unproven go
fx "repos/$CR_REPO/commits/$CR_SHA/pulls" '[]'
check "ci-reuse: no pull request at all: runs" unproven go
cr_base
rm "$CRF/$(fxp "repos/$CR_REPO/actions/runs/101/jobs?filter=latest&per_page=100")"
check "ci-reuse: an API error (no job list): runs" unproven go
apierr_kept() { reuse go | grep '^reason=no job list for run 101: gh: Not Found (HTTP 404)' >/dev/null; }
check "ci-reuse: ... and the reason keeps the API's error" apierr_kept
cr_base
rm "$CRF/$(fxp "repos/$CR_REPO/git/commits/$CR_SHA")"
check "ci-reuse: an API error (no commit): runs" unproven go
cr_base
cr_files
check "ci-reuse: a merge whose diff lists no files: runs" unproven go
usage() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" bash scripts/ci-reuse.sh "$@" >/dev/null 2>&1; [ $? = 2 ]; }
check "ci-reuse: an unknown suite is a usage error" usage e2e "$CR_SHA"
check "ci-reuse: a short sha is a usage error" usage go 1111111
check "ci-paths: ci-reuse.sh itself runs everything" is_all scripts/ci-reuse.sh
check "ci-paths: ci-full-green.sh itself runs everything" is_all scripts/ci-full-green.sh

# ---- full-green (scripts/ci-full-green.sh): main's runs, or the proof checked again ----
# Each of main's workflows has a push run on S, every job green; a stub
# stands for ci-reuse.sh (tested above): proven=true unless FG_PROOF=false.
FGS="$CR/reuse-stub.sh"
printf '#!/usr/bin/env bash\necho "proven=${FG_PROOF:-true}"\necho "reason=stub"\n' >"$FGS"
fg_base() {
  rm -rf "$CRF" && mkdir -p "$CRF"
  fx "repos/$CR_REPO/compare/main...$CR_SHA" '{"status":"identical"}'
  local i=0 runs=() wf suite jobs
  while IFS='|' read -r wf suite jobs; do
    i=$((i + 1))
    runs+=("{\"path\":\".github/workflows/$wf\",\"id\":$((500 + i)),\"event\":\"push\",\"status\":\"completed\",\"conclusion\":\"success\",\"created_at\":\"2026-12-09T01:00:00Z\"}")
    fg_jobs "$((500 + i))" "$jobs" success
  done < <(bash scripts/ci-full-green.sh --want)
  fx "repos/$CR_REPO/actions/runs?head_sha=$CR_SHA&per_page=100" "{\"workflow_runs\":[$(IFS=,; echo "${runs[*]}")]}"
}
fg_jobs() { # run id, job names joined by ';', conclusion, [filter]
  local j
  fx "repos/$CR_REPO/actions/runs/$1/jobs?filter=${4:-latest}&per_page=100" "$(
    IFS=';' read -ra all <<<"$2"
    for j in "${all[@]}"; do jq -n --arg n "$j" --arg c "$3" '{name: $n, conclusion: $c}'; done | jq -s '{jobs: .}')"
  [ -n "${4:-}" ] || fg_jobs "$1" "$2" "$3" all
}
fg_wf() { bash scripts/ci-full-green.sh --want | awk -F'|' -v w="$1" '$1 == w {print $3}'; }
fg_id() { bash scripts/ci-full-green.sh --want | awk -F'|' -v w="$1" '$1 == w {print 500 + NR}'; }
green_full() { PATH="$CR/bin:$PATH" REPO="$CR_REPO" REUSE="$FGS" bash scripts/ci-full-green.sh "$CR_SHA" >/dev/null 2>&1; }
fg_base
check "full-green: every workflow's run on main green: passes" green_full
fg_jobs "$(fg_id go.yml)" "$(fg_wf go.yml)" skipped
check "full-green: go skipped on main, proven on its pull request: passes" green_full
unproven_full() { FG_PROOF=false green_full; }
check "SECURE: full-green: go skipped on main, not proven: refused" not unproven_full
fg_jobs "$(fg_id go.yml)" "$(fg_wf go.yml)" skipped latest
fg_jobs "$(fg_id go.yml)" "$(fg_wf go.yml);go" failure all
check "SECURE: full-green: go skipped in a re-run, failed in an earlier attempt: refused, though proven" not green_full
fg_base
fg_jobs "$(fg_id e2e.yml)" "$(fg_wf e2e.yml)" skipped
check "SECURE: full-green: e2e (never reused) skipped: refused, whatever the proof" not green_full
fg_base
fg_jobs "$(fg_id bundle.yml)" "bundle (part 1)" success
check "SECURE: full-green: a job missing from main's run (not skipped): refused, though proven" not green_full
fg_base
fx "repos/$CR_REPO/compare/main...$CR_SHA" '{"status":"ahead"}'
check "SECURE: full-green: a commit not on main: refused" not green_full
fg_base
fx "repos/$CR_REPO/actions/runs?head_sha=$CR_SHA&per_page=100" '{"workflow_runs":[]}'
check "SECURE: full-green: no runs on main: refused" not green_full

# ---- the reused suites behave alike on a pull request and on main (review pr-289 S2.3) ----
# In the six reused workflows and gate.yml's runtime job, nothing may
# depend on the event outside this allowlist: the reuse job's own `if`
# (once, in the reuse job), runtime-e2e's Chromium exclusion on a pull
# request (gate.yml's `runtime (chromium n/4)` runs every Chromium spec
# there), and RT_ALL_ENGINES, a constant "1" on every event.
event_free() { # the workflows directory
  local d="$1" f bad=0 body
  for f in runtime-e2e.yml go.yml bundle.yml installer.yml macos.yml macos-installer.yml gate.yml; do
    [ -f "$d/$f" ] || return 1
    if [ "$f" = gate.yml ]; then
      body="$(awk '/^  runtime:$/ {p = 1; print; next} p && /^  [a-z]/ {p = 0} p' "$d/$f")"
      [ -n "$body" ] || return 1
    else
      body="$(cat "$d/$f")"
      [ "$(grep -cxF "    if: github.event_name == 'push'" <<<"$body")" = 1 ] || bad=1
      grep -A1 -x '  reuse:' <<<"$body" | grep -qxF "    if: github.event_name == 'push'" || bad=1
    fi
    grep -vE '^[[:space:]]*#' <<<"$body" |
      grep -E 'github\.(event|ref|base_ref|head_ref)|GITHUB_(EVENT|REF|BASE_REF|HEAD_REF)|E2E_FULL|RT_ALL_ENGINES|inputs\.' |
      grep -vxF "    if: github.event_name == 'push'" |
      grep -vxF "        exclude: \${{ fromJSON(github.event_name == 'pull_request' && '[{\"engine\":\"chromium\"}]' || '[]') }}" |
      grep -vxF '          RT_ALL_ENGINES: "1"' | grep -q . && bad=1
  done
  [ "$bad" = 0 ]
}
WFT=/tmp/wf
check "reused suites: no event-dependent step in the workflows as they are" event_free .github/workflows
plant() { # file, after this line (fixed string), insert this line
  rm -rf "$WFT" && cp -r .github/workflows "$WFT"
  awk -v a="$2" -v l="$3" '{print} $0 == a && !d {print l; d = 1}' "$WFT/$1" >"$WFT/x" && mv "$WFT/x" "$WFT/$1"
}
plant bundle.yml '    steps:' "      - if: github.event_name == 'push'"
check "SECURE: reused suites: a main-only step in bundle.yml fails the guard" not event_free "$WFT"
plant installer.yml '    steps:' "    if: github.event_name == 'push'"
check "SECURE: reused suites: a second event \`if\` in installer.yml fails the guard" not event_free "$WFT"
plant go.yml '    steps:' '    env: { E2E_FULL: "${{ github.ref == '"'"'refs/heads/main'"'"' }}" }'
check "SECURE: reused suites: a value from github.ref in go.yml fails the guard" not event_free "$WFT"
plant gate.yml '          RT_SPLIT: "2"' '          RT_ALL_ENGINES: ${{ github.event_name }}'
check "SECURE: reused suites: an event-dependent env in gate.yml's runtime job fails the guard" not event_free "$WFT"
plant macos.yml '    steps:' '      - run: test "$GITHUB_EVENT_NAME" = push || exit 0'
check "SECURE: reused suites: a step reading GITHUB_EVENT_NAME in macos.yml fails the guard" not event_free "$WFT"

# ---- 17. gate.yml: every pull_request event runs the whole gate (review pr-293)
# An edit or a label once ran a short path whose verdict was named apart,
# and the newest run on the head then held no `gate` (#290). Now no event
# has a path of its own: the guard fails on a job condition that is not the
# plan's, the event's action read anywhere, an `if:` on plan, a verdict
# under another name or skippable, a short exit in it, an event type
# dropped, or a concurrency group that is not one per pull request.
GY=.github/workflows/gate.yml
gate_yml_ok() {
  local y="$1" g
  grep -qx '    types: \[opened, synchronize, reopened, edited, labeled, unlabeled, ready_for_review\]' "$y" || return 1
  [ "$(grep -c '^    types:' "$y")" = 1 ] || return 1
  grep -qxF '  group: gate-${{ github.event.pull_request.number || github.ref }}' "$y" || return 1
  [ "$(grep -c '^  group:' "$y")" = 1 ] && grep -qx '  cancel-in-progress: true' "$y" || return 1
  ! grep -qE 'github\.event\.(action|label|changes|sender)|event\.action' "$y" || return 1
  # Every job's condition: the plan's word, or the verdict's always().
  ! grep -E '^    if:' "$y" | grep -vxE "    if: needs\.plan\.outputs\.[a-z0-9_]+ == 'true'|    if: always\(\)" | grep -q . || return 1
  [ "$(grep -cx '    if: always()' "$y")" = 1 ] || return 1
  sed -n '/^  plan:$/,/^    steps:$/p' "$y" | grep -q '^    if:' && return 1
  g="$(sed -n '/^  gate:$/,$p' "$y")"
  [ "$(sed -n 2,3p <<<"$g")" = "$(printf '    name: gate\n    if: always()')" ] || return 1
  ! grep -qE '^ {6,}if:|exit 0' <<<"$g"
}
check "gate.yml: every event runs the whole gate, one verdict named gate, one group per pull request" gate_yml_ok "$GY"
GP=/tmp/gy
mkdir -p "$GP"
plant() { sed "$2" "$GY" >"$GP/$1.yml"; cmp -s "$GY" "$GP/$1.yml" && return 1; ! gate_yml_ok "$GP/$1.yml"; }
check "SECURE: gate.yml guard: a label's short path on plan fails" plant plan_if "/^  plan:\$/a\\    if: github.event.action != 'labeled'"
check "SECURE: gate.yml guard: a job condition read from the event fails" plant job_if "s/^    if: needs.plan.outputs.go == 'true'/    if: needs.plan.outputs.go == 'true' \&\& github.event_name != 'x'/"
check "SECURE: gate.yml guard: the verdict named apart on an edit fails" plant name "s/^    name: gate\$/    name: \${{ github.event.action == 'edited' \&\& 'gate (edit)' || 'gate' }}/"
check "SECURE: gate.yml guard: the verdict renamed fails" plant rename 's/^    name: gate$/    name: verdict/'
check "SECURE: gate.yml guard: a skippable verdict (!cancelled(), a skipped check passes) fails" plant skip 's/^    if: always()$/    if: ${{ !cancelled() }}/'
check "SECURE: gate.yml guard: a verdict step with a condition fails" plant step_if '/^      - name: Every job the plan asked for passed/a\        if: github.event_name == '"'"'push'"'"''
check "SECURE: gate.yml guard: a short exit in the verdict fails" plant exit0 '/^          fail=0$/a\          [ -z "$SKIP" ] || exit 0'
check "SECURE: gate.yml guard: an event type dropped fails" plant types 's/edited, labeled, unlabeled, /labeled, /'
check "SECURE: gate.yml guard: a concurrency group per run fails" plant group 's/^  group: gate-\(.*\)}}$/  group: gate-\1}}-${{ github.run_id }}/'
check "SECURE: gate.yml guard: runs that do not cancel each other fail" plant cancel 's/^  cancel-in-progress: true$/  cancel-in-progress: false/'

# ---- 18. scripts/gate.sh --quick: the runtime specs a change reaches -----------
# A planted tree: specs, the libs they import (one through another), and
# dashboard files, in the repository gate.sh runs in.
QS=web/tests-runtime/tests/specs QL=web/tests-runtime/tests/lib
mkdir -p "$QS" "$QL" web/dashboard/src/tab web/dashboard/src/lib web/dashboard/src/components/sharing \
  web/dashboard/src/components/own-tab
printf "import { x } from './rt.ts';\n" >"$QL/tab-shell.ts"
printf "export const x = 1;\n" >"$QL/rt.ts"
printf "export const y = 1;\n" >"$QL/touch.ts"
for s in own-tab-shell-bar own-tab-shell-copy screens-tab-bar; do printf "import { x } from '../lib/tab-shell.ts';\n" >"$QS/$s.spec.ts"; done
for s in keybar guest-phone view own-tab; do printf "import { x } from '../lib/rt.ts';\n" >"$QS/$s.spec.ts"; done
printf "import { y } from '../lib/touch.ts';\n" >>"$QS/keybar.spec.ts"
touch web/dashboard/src/tab/TabApp.tsx web/dashboard/src/tab/TabApp.test.tsx web/dashboard/src/lib/utils.ts \
  web/dashboard/src/components/sharing/Presence.tsx web/dashboard/src/components/own-tab/OwnTab.tsx
QF=/tmp/qf
quick() { # the paths; prints the plan's lines
  printf '%s\n' "$@" >"$QF"
  bash scripts/gate.sh --quick --dry-run --files "$QF"
}
qhas() { # a line, then paths: the plan for them has that line
  local l="$1" out
  shift
  out="$(quick "$@")"
  grep -qxF -- "$l" <<<"$out"
}
OTS="specs/own-tab-shell-bar.spec.ts specs/own-tab-shell-copy.spec.ts"
check "gate --quick: a tab bar change: dev.sh on it" qhas '==> quick: dev.sh on 1 file(s)' web/dashboard/src/tab/TabApp.tsx
check "gate --quick: a tab bar change: rt-box on the own-tab-shell specs alone" \
  qhas "==> quick: rt-box on $OTS" web/dashboard/src/tab/TabApp.tsx
check "gate --quick: an unmapped dashboard path: every spec a box can run" \
  qhas '==> quick: rt-box on every spec a box can run (for web/dashboard/src/lib/utils.ts)' web/dashboard/src/lib/utils.ts
check "gate --quick: an unmapped path wins over a mapped one" \
  qhas '==> quick: rt-box on every spec a box can run (for web/dashboard/src/lib/utils.ts)' web/dashboard/src/tab/TabApp.tsx web/dashboard/src/lib/utils.ts
check "gate --quick: a dashboard path outside src (the build): every spec" \
  qhas '==> quick: rt-box on every spec a box can run (for web/dashboard/vite.config.ts)' web/dashboard/vite.config.ts
check "gate --quick: the frame runtime: every spec" \
  qhas '==> quick: rt-box on every spec a box can run (for internal/control/web/term.js)' internal/control/web/term.js
check "gate --quick: the fakes: every spec" \
  qhas '==> quick: rt-box on every spec a box can run (for web/tests-runtime/fakecp/server.mjs)' web/tests-runtime/fakecp/server.mjs
out="$(quick web/dashboard/src/tab/TabApp.test.tsx)"
check "gate --quick: a dashboard test alone: dev.sh" grep -qx '==> quick: dev.sh on 1 file(s)' <<<"$out"
check "gate --quick: a dashboard test alone: no rt-box" not grep -q rt-box <<<"$out"
check "gate --quick: a spec changed: that spec" qhas '==> quick: rt-box on specs/keybar.spec.ts' "$QS/keybar.spec.ts"
check "gate --quick: a deleted spec: nothing" qhas '==> quick: no dashboard or runtime path changed' "$QS/gone.spec.ts"
check "gate --quick: a lib changed: the specs that import it" qhas '==> quick: rt-box on specs/keybar.spec.ts' "$QL/touch.ts"
check "gate --quick: a lib imported through another lib: its specs too" \
  qhas "==> quick: rt-box on specs/guest-phone.spec.ts specs/keybar.spec.ts specs/own-tab-shell-bar.spec.ts specs/own-tab-shell-copy.spec.ts specs/own-tab.spec.ts specs/screens-tab-bar.spec.ts specs/view.spec.ts" "$QL/rt.ts"
check "gate --quick: tab-shell.ts: its specs and no other" \
  qhas "==> quick: rt-box on $OTS specs/screens-tab-bar.spec.ts" "$QL/tab-shell.ts"
check "gate --quick: the sharing components: their specs" \
  qhas "==> quick: rt-box on specs/guest-phone.spec.ts $OTS specs/view.spec.ts" web/dashboard/src/components/sharing/Presence.tsx
check "gate --quick: Go and docs: left to gate.sh, each named" \
  test "$(quick internal/cp/a.go docs/x.md | grep -c '^==> quick leaves to scripts/gate.sh: ')" = 2
check "gate --quick: a mapped path: its spec" qhas '==> quick: rt-box on specs/own-tab.spec.ts' web/dashboard/src/components/own-tab/OwnTab.tsx
rm "$QS/own-tab.spec.ts"
check "gate --quick: a mapped path whose specs are gone: every spec, not none" \
  qhas '==> quick: rt-box on every spec a box can run (for web/dashboard/src/components/own-tab/OwnTab.tsx)' web/dashboard/src/components/own-tab/OwnTab.tsx
# Run (not dry): the box check gets the specs, the dev check the files.
GQ=/tmp/gq
mkdir -p "$GQ"
cat >"$GQ/check" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$GATE_QUICK_SPECS" >"/tmp/gq/specs-$1"
printf '%s\n' "$GATE_QUICK_DEV" >"/tmp/gq/dev-$1"
EOF
chmod +x "$GQ/check"
printf '%s\n' web/dashboard/src/tab/TabApp.tsx >"$QF"
GATE_TEST_CHECK="$GQ/check" GATE_LOGS="$GQ/logs" bash scripts/gate.sh --quick --files "$QF" >"$GQ/out" 2>&1
check "gate --quick: two checks, dev and box" test -f "$GQ/specs-box" -a -f "$GQ/dev-dev"
check "gate --quick: the box check gets the specs" test "$(paste -sd' ' "$GQ/specs-box" 2>/dev/null)" = "$OTS"
check "gate --quick: the dev check gets the files" grep -qx web/dashboard/src/tab/TabApp.tsx "$GQ/dev-dev"
rm -rf web/tests-runtime web/dashboard

# ---- 19. scripts/rt-box.sh: which spec files a filter names, and refusals ------
# spec_files and refused_why, from the script itself, over a planted tree.
eval "$(sed -n '/^spec_files() {/,/^}/p; /^refused_why() {/,/^}/p' scripts/rt-box.sh)"
SPEC_DIR=/tmp/rb/specs
mkdir -p "$SPEC_DIR"
for s in own-tab own-tab-shell-bar own-tab-shell-copy baseline; do touch "$SPEC_DIR/$s.spec.ts"; done
files_of() { spec_files "$1" | paste -sd' '; }
check "rt-box: own-tab-shell names its split files" test "$(files_of own-tab-shell)" = "own-tab-shell-bar.spec.ts own-tab-shell-copy.spec.ts"
check "rt-box: a file:line names that file" test "$(files_of own-tab-shell-bar.spec.ts:40)" = own-tab-shell-bar.spec.ts
check "rt-box: specs/own-tab.spec.ts names that file alone" test "$(files_of specs/own-tab.spec.ts)" = own-tab.spec.ts
check "rt-box: a filter matching nothing names nothing" test -z "$(files_of nosuch)"
BOX_REFUSED=("baseline.spec.ts=planted")
check "rt-box: a refused spec is refused, with why" test "$(refused_why baseline.spec.ts)" = planted
check "rt-box: another spec is not" not refused_why own-tab.spec.ts
# Firefox (no WebRTC connection in a box) is refused before anything is built.
out="$(bash scripts/rt-box.sh --project firefox own-tab 2>&1)"
check "rt-box: Firefox is refused, pointing at runtime-e2e.sh" \
  test "$?" = 2 -a -n "$(grep -F 'scripts/runtime-e2e.sh --project=firefox' <<<"$out")"
check "rt-box: --shards 0 is refused" not bash scripts/rt-box.sh --shards 0 own-tab 2>/dev/null

# ---- 20. staging and promotion: lem-staging-pull, lem-promote, lem-deploy.sh, lem-green
# (Kept last: a section added before it renumbers this line only.)
# Their own fakes, PATH and fixture repository (scripts/test/staging-test.sh).
# lem-green's table is ci-full-green.sh's (release-check), the suite column
# included: a workflow marked - there is never counted skipped by staging.
green_tables_match() { diff <(bash "$1" want) <(bash scripts/ci-full-green.sh --want) >/dev/null; }
check "SECURE: lem-green: its workflows, suites and jobs are release-check's (scripts/ci-full-green.sh --want)" \
  green_tables_match deploy/bin/lem-green
LG="$(mktemp -d)"
sed 's/^e2e\.yml|-|/e2e.yml|e2e|/' deploy/bin/lem-green >"$LG/suite"
check "SECURE: lem-green: e2e.yml made reusable in lem-green alone fails the table check" not green_tables_match "$LG/suite"
sed 's/;go (tmux 3\.2a)$//' deploy/bin/lem-green >"$LG/job"
check "SECURE: lem-green: a job dropped from lem-green alone fails the table check" not green_tables_match "$LG/job"
rm -rf "$LG"
# lem-green counts a skipped job of a reusable workflow, whatever skipped
# it: so the only thing that may skip one is reuse.yml's verdict (review
# pr-296 N1). In each workflow of lem-green's table, read job by job (the
# job-level `needs:`, `if:` and `uses:`): a reusable one (suite not -) has
# its reuse job (push only, reuse.yml, its own suite) and every other job
# exactly the reuse condition on `needs: reuse`, or, chained, exactly
# success of one such job; a `-` one has no job condition at all.
REUSE_IF="\${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}"
wf_jobs() { # FILE: id, needs, number of if lines, if, uses (0x1f between: not whitespace, so an empty field stays), a job a line
  awk 'function out() {if (id != "") print id "\037" nd "\037" n "\037" cond "\037" us}
    /^jobs:$/ {j = 1; next}
    j && /^[^ #]/ {out(); id = ""; j = 0}
    j && /^  [A-Za-z0-9_-]+:$/ {out(); id = substr($0, 3, length($0) - 3); nd = ""; n = 0; cond = ""; us = ""; next}
    j && id != "" && /^    needs:/ {nd = substr($0, 12)}
    j && id != "" && /^    if:/ {n++; cond = substr($0, 9)}
    j && id != "" && /^    uses:/ {us = substr($0, 11)}
    END {out()}' "$1"
}
skip_only_by_reuse() { # the workflows directory
  local d="$1" wf suite jobs f id nd n cond us direct
  while IFS='|' read -r wf suite jobs; do
    f="$d/$wf"
    [ -f "$f" ] && [ -n "$(wf_jobs "$f")" ] || return 1
    if [ "$suite" = - ]; then
      while IFS=$'\037' read -r id nd n cond us; do [ "$n" = 0 ] || return 1; done < <(wf_jobs "$f")
      continue
    fi
    direct=" "
    while IFS=$'\037' read -r id nd n cond us; do
      [ "$id" != reuse ] && [ "$nd" = reuse ] && [ "$n" = 1 ] && [ "$cond" = "$REUSE_IF" ] && direct="$direct$id "
    done < <(wf_jobs "$f")
    [ "$direct" != " " ] || return 1
    while IFS=$'\037' read -r id nd n cond us; do
      [ "$n" = 1 ] || return 1
      if [ "$id" = reuse ]; then
        [ "$cond" = "github.event_name == 'push'" ] && [ "$us" = ./.github/workflows/reuse.yml ] && [ -z "$nd" ] || return 1
        awk '/^  reuse:$/ {p = 1; next} p && /^  [^ ]/ {p = 0} p' "$f" | grep -qx "      suite: $suite" || return 1
      elif [ "$nd" = reuse ]; then
        [ "$cond" = "$REUSE_IF" ] || return 1
      else
        [[ "$direct" == *" $nd "* ]] && [ "$cond" = "\${{ !cancelled() && needs.$nd.result == 'success' }}" ] || return 1
      fi
    done < <(wf_jobs "$f")
  done < <(bash deploy/bin/lem-green want)
}
check "SECURE: lem-green: in its workflows only reuse.yml's verdict can skip a job" skip_only_by_reuse .github/workflows
SK=/tmp/skip-guard
skip_plant() { # file, sed expression: the guard passes the copy, and fails once it is planted
  rm -rf "$SK" && cp -r .github/workflows "$SK"
  skip_only_by_reuse "$SK" || return 1
  sed -i "$2" "$SK/$1"
  ! cmp -s ".github/workflows/$1" "$SK/$1" && ! skip_only_by_reuse "$SK"
}
check "SECURE: skip guard: \`if: false\` on macos.yml's job fails" \
  skip_plant macos.yml "s/^    if: \${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}\$/    if: false/"
check "SECURE: skip guard: an added \`&& vars.X == 'true'\` on installer.yml's job fails" \
  skip_plant installer.yml "0,/^    if: \${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}\$/s//    if: \${{ !cancelled() \&\& needs.reuse.outputs.proven != 'true' \&\& vars.X == 'true' }}/"
check "SECURE: skip guard: the condition removed from go.yml's \`go (tmux 3.8)\` fails" \
  skip_plant go.yml '/^  go-tmux:$/,/^    if:/{/^    if:/d}'
check "SECURE: skip guard: a second job condition in bundle.yml fails" \
  skip_plant bundle.yml "/^    if: \${{ !cancelled() && needs.reuse.outputs.proven != 'true' }}\$/a\\    if: false"
check "SECURE: skip guard: \`if: false\` before the reuse condition of go.yml's \`go (tmux 3.8)\` fails" \
  skip_plant go.yml '/^  go-tmux:$/,/^    if:/{/^    if:/s/^/    if: false\n/}'
check "SECURE: skip guard: a chained job in macos-installer.yml on an added condition fails" \
  skip_plant macos-installer.yml "0,/needs.release.result == 'success' }}\$/s//needs.release.result == 'success' \&\& vars.X == 'true' }}/"
check "SECURE: skip guard: a reuse job asking for another suite (go.yml) fails" \
  skip_plant go.yml 's/^      suite: go$/      suite: bundle/'
check "SECURE: skip guard: a job condition in dashboard.yml (suite -) fails" \
  skip_plant dashboard.yml "/^    name: dashboard\$/a\\    if: github.ref == 'refs/heads/main'"
check "SECURE: skip guard: \`if: false\` on e2e.yml's job (suite -) fails" \
  skip_plant e2e.yml '/^    name: e2e (/a\    if: false'
rm -rf "$SK"
if bash scripts/test/staging-test.sh; then ok "staging and promotion scripts"; else bad "staging and promotion scripts"; fi

echo "harness-test: $fails failed"
[ "$fails" = 0 ]
