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
# The deployment bundle's test (deploy/test/README.md).
#
# Brings up the production compose files, deploy/control/compose.yaml and
# deploy/turn/compose.yaml, each as its own project with the bundle's own
# scripts (deploy/bin: lem-renew, lem-up, lem-admin, lem-selfcheck,
# lem-backup, lem-restore), on one internal network with no route out,
# around a world of fakes (deploy/test/world.yaml): a throwaway CA, DNS and
# a Route 53 that enforces the IAM policy the operator attaches (fakeaws),
# Let's Encrypt's test server (pebble), the fake OIDC provider, two
# machines and the probe. Then it proves, in order:
#   - lego obtains both instances' certificates (DNS-01 through the fake
#     Route 53 with the scoped key; HTTP-01 for the relay) and nginx serves;
#   - the dashboard loads, the headers, sign-in with signup "allowlist",
#     both machines enrol, terminals open direct and through the relay with
#     the production coturn configuration (e2e/probe, TestBundle* and the
#     baseline tests);
#   - every container is read-only, unprivileged and limited; no secret is
#     in an image, a compose file or a container's configuration; every
#     secret file is 0600 and its reader's;
#   - the admin dashboard is a socket, never a port: lem-control
#     listens on TCP 8082 alone, the socket is 0660 in a 2750 setgid
#     directory, only its group connects, the API answers over it, and the
#     public name answers /admin with nginx's own 404;
#   - the terminator conformance checks, with an echo backend in
#     lem-control's place; the self-check's warnings and the byte stop;
#     renewal reloads only on a changed certificate;
#   - a snapshot, changes after it, and restores from it (hosted: the
#     snapshot's data directory; self-hosted: lem-backup's tar), each of
#     the restore's steps seen to take;
#   - for every security-relevant setting, the defect planted in a container
#     makes its check fail, and the check passes again once it is restored
#     (the table printed at the end, also in $OUT/plants.txt).
#
# Images: lem-e2e/b<name>:dev-<checkout id> (scripts/lib/build.sh), built
# once with Lem's builder; the pinned images of deploy/pins.env and
# deploy/test/test-pins.env are pulled. Projects:
# lem-e2e-<checkout id>-bundle-<run>-{world,cp,turn}, torn down on any exit
# (scripts/e2e-clean.sh --mine finds a killed run's). Output: deploy/test/out
# (or $BUNDLE_OUT), deleted before a run only if these scripts made it.
#
#   scripts/bundle-test.sh
#   BUNDLE_SKIP_PLANTS=1 scripts/bundle-test.sh   # the checks without the plants
#   BUNDLE_PART=1 scripts/bundle-test.sh          # one half (CI runs 1 and 2 at once)
#
# BUNDLE_PART: "all" (the default) runs everything. 1 or 2 runs the common
# start (images, the world, certificates, both stacks, containment,
# hardening, secrets, the main probe run) and then one half of what
# follows: 1 the release image, nginx, the terminator, container hardening,
# secrets, the admin dashboard, sign-up, the CP's self-check, Route 53 and
# coturn; 2 the TURN host's self-check, the byte stop, renewal, CAA, the
# restore gate, the failure signal, backup and restore. Within each half,
# sections that share nothing run at the same time (lane, below).
# Neither half needs anything the other does (each section starts from a
# known state), so 1 and 2 together run every check and plant "all" runs.
# ---------------------------------------------------------------------------

set -euo pipefail

PART="${BUNDLE_PART:-all}"
case "$PART" in
  all | 1 | 2) ;;
  *) echo "bundle: BUNDLE_PART is all, 1 or 2, not '$PART'" >&2; exit 2 ;;
esac
# part N: this run includes half N.
part() { [ "$PART" = all ] || [ "$PART" = "$1" ]; }

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=lib/build.sh
. "$REPO_ROOT/scripts/lib/build.sh"
set -a
# shellcheck source=../deploy/pins.env
. "$REPO_ROOT/deploy/pins.env"
# shellcheck source=../deploy/test/test-pins.env
. "$REPO_ROOT/deploy/test/test-pins.env"
set +a

RUN="$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')"
P="${BUNDLE_PROJECT:-lem-e2e-$LEM_CHECKOUT_ID-bundle-$RUN}"
WORLD="$P-world" CP="$P-cp" TURN="$P-turn"
export BUNDLE_WORLD="$WORLD" BUNDLE_WORLD_NET="${WORLD}_world" BUNDLE_TAG="dev-$LEM_CHECKOUT_ID"
OUT="$(lem_fresh_out "${BUNDLE_OUT:-$REPO_ROOT/deploy/test/out}" "$REPO_ROOT/deploy/test/out")" || exit 1
STAGE="$OUT/stage"
mkdir -m 0700 "$STAGE"
started=$SECONDS
rc=0

# Each line carries the seconds since the start, so a log shows where the time went.
say() { printf '==> [%4d s] %s\n' "$((SECONDS - started))" "$*"; }
note() { printf '    %s\n' "$*"; }
fail() {
  printf '    FAIL: %s\n' "$*" >&2
  rc=1
}

# The results: one row per check and per plant.
RESULTS="$OUT/plants.txt"
# The plants' own log: every check's output, each plant's steps and seconds.
PLOG="$OUT/plants.log"
# Where a plant puts its changed copy of deploy/bin (each lane its own).
PLANT_BIN="$STAGE/plant/bin"
printf '%-34s | %-44s | %-52s | %s\n' "control" "check" "defect planted" "result" >"$RESULTS"
row() { printf '%-34s | %-44s | %-52s | %s\n' "$1" "$2" "$3" "$4" >>"$RESULTS"; }

# ---- the network -------------------------------------------------------------
# A free /24 under 172.30.0.0/16, reserved against runs picking at once
# (lem_pick_subnet in lib/build.sh).
pick_subnet() { lem_pick_subnet bundle "$@"; }
BUNDLE_NET="${BUNDLE_NET:-$(pick_subnet)}" || exit 1
export BUNDLE_NET
N="$BUNDLE_NET"

WORLDC=(docker compose --project-name "$WORLD" --file deploy/test/world.yaml)
CPC=(docker compose --project-name "$CP" --project-directory deploy/control --file deploy/control/compose.yaml
  --file deploy/test/cp.yaml --env-file deploy/pins.env --env-file "$STAGE/cp.env")
TURNC=(docker compose --project-name "$TURN" --project-directory deploy/turn --file deploy/turn/compose.yaml
  --file deploy/test/turn.yaml --env-file deploy/pins.env --env-file "$STAGE/turn.env")
# The template's own coturn, half 1's last check (deploy/test/peers.yaml).
PEERS="$P-peers"
PEERSC=(docker compose --project-name "$PEERS" --file deploy/test/peers.yaml --env-file deploy/pins.env)

# The bundle's own scripts, as on each instance, pointed at this run.
cp_x() {
  env LEM_TEST=1 LEM_NO_SYSLOG=1 LEM_BUNDLE="$REPO_ROOT" LEM_ENV="$STAGE/cp.env" LEM_PROJECT="$CP" \
    LEM_COMPOSE_OVERRIDES="$REPO_ROOT/deploy/test/cp.yaml" LEM_GATE="$STAGE/cp-gate" LEM_ETC="$STAGE/cp-etc" \
    LEM_STATE_DIR="$STAGE/cp-state" LEM_DISK_PATH="$STAGE" LEM_CLOCK_SYNCED=yes \
    LEM_INSTANCE_ID_FILE="$STAGE/cp-instance-id" LEM_GATE_HOOK="$STAGE/gate-hook-cp" LEM_ADMIN_DIR="$STAGE/cp-admin" "$@"
}
turn_x() {
  env LEM_TEST=1 LEM_NO_SYSLOG=1 LEM_BUNDLE="$REPO_ROOT" LEM_ENV="$STAGE/turn.env" LEM_PROJECT="$TURN" \
    LEM_COMPOSE_OVERRIDES="$REPO_ROOT/deploy/test/turn.yaml" LEM_GATE="$STAGE/turn-gate" LEM_ETC="$STAGE/turn-etc" \
    LEM_STATE_DIR="$STAGE/turn-state" LEM_DISK_PATH="$STAGE" LEM_CLOCK_SYNCED=yes LEM_NET_STATS="$STAGE/netstats" \
    LEM_INSTANCE_ID_FILE="$STAGE/turn-instance-id" LEM_GATE_HOOK="$STAGE/gate-hook-turn" LEM_PORT_FLOOR_FILE="$STAGE/turn-port-floor" \
    LEM_NFT="${LEM_NFT_TEST:-$STAGE/nft}" LEM_NFT_SCRATCH="$STAGE/nft-scratch" "$@"
}

# ---- teardown, whatever happens ------------------------------------------------
# The sections running in the background (lane, below), by name.
declare -A LANE_PID=()
cleanup() {
  local code=$?
  set +e
  trap '' INT TERM
  for p in ${LANE_PID[@]+"${LANE_PID[@]}"}; do pkill -TERM -P "$p" 2>/dev/null; kill "$p" 2>/dev/null; done
  say "collecting logs into $OUT"
  for p in world cp turn; do
    case "$p" in
      world) c=("${WORLDC[@]}" --profile machines --profile run --profile tools) ;;
      cp) c=("${CPC[@]}" --profile acme --profile admin) ;;
      turn) c=("${TURNC[@]}" --profile acme) ;;
    esac
    timeout 60 "${c[@]}" logs --no-color --timestamps >"$OUT/$p.log" 2>&1
  done
  timeout 60 "${WORLDC[@]}" cp fakeaws:/logs "$OUT/logs" >/dev/null 2>&1
  if [ -n "${BUNDLE_KEEP:-}" ]; then
    say "BUNDLE_KEEP: left running; remove with scripts/e2e-clean.sh --mine --yes"
    cat "$RESULTS"
    exit 1
  fi
  docker rm -f "$CP-echo" "$CP-hang" "$WORLD-probe" "$WORLD-probe2" >/dev/null 2>&1
  say "tearing down $P-{world,cp,turn,peers}"
  for p in "$P-peers" "$CP" "$TURN" "$WORLD"; do lem_teardown_project "$p" || code=1; done
  for i in $(docker image ls -q --filter "label=org.lem.bundle-plant=$P" 2>/dev/null); do docker image rm -f "$i" >/dev/null 2>&1; done
  echo
  cat "$RESULTS"
  say "wall clock: $((SECONDS - started)) s"
  lem_checkout_footprint
  [ "$rc" = 0 ] || code=1
  exit "$code"
}
start_reaper() {
  local pid=$$
  (
    setsid bash -c '
      trap "" INT TERM HUP
      while kill -0 "$1" 2>/dev/null; do sleep 2; done
      '"$(declare -f lem_teardown_project)"'
      docker rm -f "$3-echo" "$3-hang" >/dev/null 2>&1
      for p in "$5" "$3" "$4" "$2"; do lem_teardown_project "$p"; done
    ' reaper "$pid" "$WORLD" "$CP" "$TURN" "$P-peers" </dev/null >/dev/null 2>&1 &
  )
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP
[ -n "${BUNDLE_KEEP:-}" ] || start_reaper

# ---- secrets (the world's compose file names the fake IdP's) ---------------------------
rnd() { head -c "$1" /dev/urandom | base64 | tr -d '\n=' | tr '+/' '-_'; }
umask 077
TURN_SECRET="$(rnd 33)"
OIDC_SECRET="$(rnd 24)"
AWS_KEY_ID="AKIA$(head -c 10 /dev/urandom | base32 | tr -d '=' | cut -c1-16)"
AWS_SECRET="$(rnd 30)"
export BUNDLE_TURN_SECRET="$TURN_SECRET" BUNDLE_OIDC_SECRET="$OIDC_SECRET" BUNDLE_AWS_KEY_ID="$AWS_KEY_ID"
SECRETS=("$TURN_SECRET" "$OIDC_SECRET" "$AWS_SECRET")
mkdir -p "$STAGE/cp-secrets-control" "$STAGE/cp-secrets-lego" "$STAGE/turn-secrets" "$STAGE/cp-etc/control" \
  "$STAGE/empty" "$STAGE/lego-empty/certificates" "$STAGE/world-fakeaws" "$STAGE/cp-gate" "$STAGE/turn-gate" \
  "$STAGE/netstats" "$STAGE/plant" "$STAGE/gate-open/enabled" "$STAGE/turn-etc"
# The instance ids: cloud-init's (LEM_INSTANCE_ID_FILE) and the one the gate
# was opened on (LEM_ETC/instance-id), the same at first, as provision.sh
# leaves them.
for r in cp turn; do
  echo "i-bundle-$RUN-1" >"$STAGE/$r-instance-id"
  echo "i-bundle-$RUN-1" >"$STAGE/$r-etc/instance-id"
  # The gate hook: what the host's bind mount does by itself, the test's
  # gate volume follows the host-side gate (its `enabled` subdirectory,
  # which the containers mount by subpath).
  p="$CP"
  [ "$r" = turn ] && p="$TURN"
  cat >"$STAGE/gate-hook-$r" <<EOF
#!/bin/sh
case "\$1" in
  close) c='rm -rf /d/enabled' ;;
  open) c='mkdir -p /d/enabled' ;;
  *) exit 2 ;;
esac
exec docker run --rm --network none --label $LEM_LABEL=bundle -v ${p}_gate:/d $DEBIAN_IMAGE sh -c "\$c"
EOF
  chmod 0755 "$STAGE/gate-hook-$r"
done
printf '%s' "$TURN_SECRET" >"$STAGE/cp-secrets-control/turn-secret"
printf '%s' "$OIDC_SECRET" >"$STAGE/cp-secrets-control/oidc-client-secret"
printf '[default]\naws_access_key_id = %s\naws_secret_access_key = %s\n' "$AWS_KEY_ID" "$AWS_SECRET" >"$STAGE/cp-secrets-lego/aws-credentials"
printf '%s' "$TURN_SECRET" >"$STAGE/turn-secrets/turn-secret"
printf '0\n' >"$STAGE/netstats/rx_bytes"
# The TURN host's port floor, as provision.sh sets it (lem-up reads it).
printf '443\n' >"$STAGE/turn-port-floor"
printf '0\n' >"$STAGE/netstats/tx_bytes"
umask 022

# ---- images ------------------------------------------------------------------------
say "building images (lem-e2e/b*:$BUNDLE_TAG, builder $LEM_BUILDER), and the test release beside them"
lem_builder
# The production lem-control image is the signed release's: a TEST
# release, signed by a throwaway key that its
# ceremony tree pins (deploy/test/release.Dockerfile), turned into the
# image by that tree's own `lem-build-image --release`, exactly as the
# operator runs it in a checkout of the release's tag. The run's CP is
# that image; the source build is the documented fallback. The release
# builds while the images do (neither needs the other; the builder runs
# both at once).
REL="$STAGE/rel"
docker buildx build --builder "$LEM_BUILDER" --progress "${LEM_BUILD_PROGRESS:-quiet}" \
  --label "$LEM_LABEL=bundle" --label "$LEM_CHECKOUT_LABEL=$LEM_CHECKOUT" \
  --build-arg GO_IMAGE="$GO_IMAGE" --build-arg NODE_IMAGE="$NODE_IMAGE" \
  --file deploy/test/release.Dockerfile --output "type=local,dest=$REL" . >"$OUT/release-build.log" 2>&1 &
LANE_PID[release]=$!
# The source-built lem-control image (profile build) is the fallback half 1
# checks (c_fallback); half 2 never runs it, so does not build it.
profiles=(--profile machines --profile run --profile tools)
part 1 && profiles+=(--profile build)
IMAGES="$(lem_compose_build "${WORLDC[@]}" "${profiles[@]}")"
printf '%s\n' "$IMAGES" | sed 's/^/==> image /'
if part 1; then
  SOURCE_IMAGE="$(awk -v t="lem-e2e/bcontrol:$BUNDLE_TAG" '$1 == t {print $2}' <<<"$IMAGES")"
  [[ "$SOURCE_IMAGE" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "bundle: the lem-control image was not built" >&2; exit 1; }
fi

# The host firewall as provision.sh renders it (no private-drop set).
fw_render() { # TEMPLATE OUT
  sed -e "s/@LEM_EXT_IF@/eth0/g" -e "s|@LEM_PRIVATE_DROP@||g" -e "s/@LEM_UID_TURN@/64534/g" "$1" >"$2"
  sed -i '/@private_drop/d; /set private_drop/,/^\t}/d' "$2"
}
# The TURN host's nft, for lem-up and lem-selfcheck (lem-common.sh): LEM_NFT
# answers `list chain inet lem_host output` with turn-nft-output, a listing
# nft itself printed; LEM_NFT_SCRATCH loads a ruleset into a throwaway
# network namespace (a container with no network) and lists it with the
# same nft, passed through nft-print.sed (empty: as nft prints it), and
# fails while nft-scratch-off exists (no namespace to be had). The listings:
#   turn-nft-loaded   the template loaded
#   turn-nft-flushed  then `flush ruleset`, as another firewall does
#   turn-nft-old      a host provisioned before the own-host rules (the
#                     metadata rule alone)
#   turn-nft-accept   an accept for coturn's uid before the drops
#   turn-nft-nohook   the chain without its output hook
#   turn-nft-alt      the template's rules as another nft release might
#                     print them (nft-print-alt.sed: each port match with
#                     its protocol shown)
fw_render deploy/host/nftables.nft.template "$STAGE/fw-host.nft"
grep -v 'fib daddr type local' "$STAGE/fw-host.nft" >"$STAGE/fw-host-old.nft"
sed '/type filter hook output/a\		meta skuid 64534 accept' "$STAGE/fw-host.nft" >"$STAGE/fw-host-accept.nft"
sed '/type filter hook output/d' "$STAGE/fw-host.nft" >"$STAGE/fw-host-nohook.nft"
grep -v 'meta skuid' "$STAGE/fw-host.nft" >"$STAGE/fw-host-empty.nft"
fw_list() { # NFT-FILE: the output chain's listing after loading it
  docker run --rm -i --network none --label "$LEM_LABEL=bundle" --cap-drop ALL --cap-add NET_ADMIN --entrypoint sh \
    "lem-e2e/btools:$BUNDLE_TAG" -c 'cat >/tmp/f.nft && nft -f /tmp/f.nft && nft list chain inet lem_host output && nft flush ruleset &&
      echo === && { nft list chain inet lem_host output 2>/dev/null || true; }' <"$1"
}
fwl="$(fw_list "$STAGE/fw-host.nft")" || { echo "bundle: the host firewall's template did not load" >&2; exit 1; }
sed '/^===$/,$d' <<<"$fwl" >"$STAGE/turn-nft-loaded"
sed '1,/^===$/d' <<<"$fwl" >"$STAGE/turn-nft-flushed"
for l in old accept nohook empty; do
  fwl="$(fw_list "$STAGE/fw-host-$l.nft")" || { echo "bundle: the host firewall's $l variant did not load" >&2; exit 1; }
  sed '/^===$/,$d' <<<"$fwl" >"$STAGE/turn-nft-$l"
done
printf '%s\n' 's/ udp sport / meta l4proto udp udp sport /' 's/ tcp sport / meta l4proto tcp tcp sport /' >"$STAGE/nft-print-alt.sed"
sed -f "$STAGE/nft-print-alt.sed" "$STAGE/turn-nft-loaded" >"$STAGE/turn-nft-alt"
: >"$STAGE/nft-print.sed"
grep -q 'fib daddr type local' "$STAGE/turn-nft-loaded" && ! grep -q skuid "$STAGE/turn-nft-flushed" &&
  grep -q 'skuid 64534 ip daddr 169.254.169.254' "$STAGE/turn-nft-old" && ! grep -q 'fib daddr' "$STAGE/turn-nft-old" &&
  grep -qx $'\t\tmeta skuid 64534 accept' "$STAGE/turn-nft-accept" && grep -q 'fib daddr type local' "$STAGE/turn-nft-nohook" &&
  ! grep -q 'hook output' "$STAGE/turn-nft-nohook" && grep -q 'meta l4proto udp udp sport' "$STAGE/turn-nft-alt" &&
  grep -q 'hook output' "$STAGE/turn-nft-empty" && ! grep -q skuid "$STAGE/turn-nft-empty" ||
  { echo "bundle: the host firewall's listings are not what they should be ($STAGE/turn-nft-*)" >&2; exit 1; }
cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
# What the last provision.sh installed ($LEM_ETC/nftables.nft): this
# bundle's template, or (fw_installed old) one from before the own-host rules.
fw_installed() { cp "$STAGE/fw-host${1:+-$1}.nft" "$STAGE/turn-etc/nftables.nft"; }
fw_installed
# A docker whose `up` fails (a failed start), everything else the real one.
mkdir -p "$STAGE/faildocker"
printf '%s\n' '#!/bin/sh' 'case " $* " in *" up "*) echo "docker stand-in: up fails" >&2; exit 1 ;; esac' \
  "exec $(command -v docker) \"\$@\"" >"$STAGE/faildocker/docker"
chmod 0755 "$STAGE/faildocker/docker"
{
  echo '#!/usr/bin/env bash'
  echo '# The bundle test'"'"'s stand-in for the TURN host'"'"'s nft (LEM_NFT).'
  echo '[ "$*" = "list chain inet lem_host output" ] || { echo "nft stand-in: not $*" >&2; exit 2; }'
  printf '[ -s %q ] || { echo "Error: No such file or directory" >&2; exit 1; }\n' "$STAGE/turn-nft-output"
  printf 'cat %q\n' "$STAGE/turn-nft-output"
} >"$STAGE/nft"
{
  echo '#!/usr/bin/env bash'
  echo '# The bundle test'"'"'s throwaway namespace for the TURN host'"'"'s nft (LEM_NFT_SCRATCH).'
  echo 'set -o pipefail'
  printf '[ ! -e %q ] || exit 1\n' "$STAGE/nft-scratch-off"
  printf 'docker run --rm -i --network none --label %q --cap-drop ALL --cap-add NET_ADMIN --entrypoint sh %q \\\n' "$LEM_LABEL=bundle" "lem-e2e/btools:$BUNDLE_TAG"
  echo "  -c 'cat >/tmp/f.nft && nft -f /tmp/f.nft && nft list chain inet lem_host output' |"
  printf '  sed -f %q\n' "$STAGE/nft-print.sed"
} >"$STAGE/nft-scratch"
chmod 0755 "$STAGE/nft" "$STAGE/nft-scratch"

say "the signed test release, and lem-build-image --release from it"
wait "${LANE_PID[release]}" || { cat "$OUT/release-build.log" >&2; echo "bundle: the test release was not built" >&2; exit 1; }
unset "LANE_PID[release]"
lem_after_build
RELV=0.1.0
# The test release's control-plane tarball is this host's architecture
# (deploy/test/release.Dockerfile); production's is amd64, lem-build-image's default.
case "$(docker info --format '{{.Architecture}}')" in
  x86_64 | amd64) RELARCH=amd64 ;;
  aarch64 | arm64) RELARCH=arm64 ;;
  *) echo "bundle: no test release for this architecture" >&2; exit 1 ;;
esac
RELT="lem-control_${RELV}_linux_${RELARCH}.tar.gz"
# The hostile copies: unsigned, one byte of the control-plane tarball
# changed, signed by another key (hard links, the changed file copied).
cp -al "$REL/good" "$REL/unsigned" && rm "$REL/unsigned/lem-release.txt.minisig"
cp -al "$REL/good" "$REL/tampered" && rm "$REL/tampered/$RELT" && cp "$REL/good/$RELT" "$REL/tampered/$RELT"
size="$(stat -c %s "$REL/tampered/$RELT")"
# One bit flipped (a fixed byte value would change nothing where the byte
# already is that value, as a reproducible tarball's can be).
byte="$(od -An -tu1 -j "$((size / 2))" -N1 "$REL/tampered/$RELT" | tr -d ' ')"
# shellcheck disable=SC2059
printf "\\$(printf %03o "$((byte ^ 1))")" | dd of="$REL/tampered/$RELT" bs=1 seek="$((size / 2))" conv=notrunc 2>/dev/null
cmp -s "$REL/good/$RELT" "$REL/tampered/$RELT" && { echo "bundle: tampering changed nothing" >&2; exit 1; }
cp -al "$REL/good" "$REL/wrong-key" && rm "$REL/wrong-key/"*.minisig && cp "$REL/other-key/"*.minisig "$REL/wrong-key/"
# release_image DIR OUT [buildx flags...]: the ceremony tree's lem-build-image.
RELSRC="$REL/src"
release_image() {
  local dir="$1" out="$2"
  shift 2
  (cd "$RELSRC" && LEM_PLATFORM="linux/$RELARCH" \
    LEM_BUILDX_FLAGS="--builder $LEM_BUILDER --label $LEM_LABEL=bundle --label $LEM_CHECKOUT_LABEL=$LEM_CHECKOUT $*" \
    deploy/bin/lem-build-image --release "$dir" "$out")
}
release_image "$REL/good" "$STAGE/control-release.tar.gz" --progress quiet --tag "lem-e2e/bcontrol-release:$BUNDLE_TAG" \
  >"$OUT/release-image.log" 2>&1 || { cat "$OUT/release-image.log" >&2; echo "bundle: lem-build-image --release refused the good release" >&2; exit 1; }
cat "$OUT/release-image.log"
# What upgrade.md has the operator do on the instance: check the tar's
# SHA-256 that lem-build-image printed, docker load it, and pin the id
# docker load prints (the image store's own id, which may differ from the
# workstation's).
TAR="$STAGE/control-release.tar.gz"
want="$(sed -n "s|^  $TAR sha256 \([0-9a-f]\{64\}\)\$|\1|p" "$OUT/release-image.log")"
[ -n "$want" ] && [ "$(sha256sum <"$TAR" | cut -d' ' -f1)" = "$want" ] ||
  { echo "bundle: the image tar does not match the SHA-256 lem-build-image printed" >&2; exit 1; }
CONTROL_IMAGE="$(gunzip -c "$TAR" | docker load | sed -n 's/^Loaded image ID: \(sha256:[0-9a-f]\{64\}\)$/\1/p')"
[[ "$CONTROL_IMAGE" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "bundle: docker load of lem-build-image's tar printed no image id" >&2; exit 1; }
rm -f "$TAR"
image_of() { awk -v t="lem-e2e/b$1:$BUNDLE_TAG" '$1 == t {print $2}' <<<"$IMAGES"; }
say "pulling the pinned images"
for i in "$NGINX_IMAGE" "$LEGO_IMAGE" "$COTURN_IMAGE" "$DEBIAN_IMAGE"; do docker pull -q "$i" >/dev/null; done
check_images() {
  lem_check_images "$IMAGES" "$WORLD" ||
    { echo "bundle: ABORTING before $1: the images changed under this run" >&2; exit 1; }
}

# ---- the variables files, the volumes -------------------------------------------------

common_env() {
  cat <<EOF
LEM_APP_HOST=app.lem.test
LEM_ORIGIN_SUFFIX=lemhost.test
LEM_TURN_HOST=turn.lem.test
LEM_ACME_EMAIL=owner@lem.test
LEM_ACME_SERVER=https://pebble.lem.test:14000/dir
LEM_MAINTENANCE_CALENDAR="Sun *-*-* 03:00:00 UTC"
LEM_CERT_WARN_DAYS=14
LEM_DISK_WARN_PCT=100
EOF
}
{
  echo "LEM_ROLE=cp"
  common_env
  cat <<EOF
LEM_CONTROL_IMAGE=$CONTROL_IMAGE
LEM_SIGNUP=allowlist
LEM_PROVIDERS=oidc
LEM_OIDC_SLUG=idp
LEM_OIDC_ISSUER=https://idp.lem.test
LEM_OIDC_CLIENT_ID=lem-bundle
LEM_OIDC_DISPLAY_NAME="Test IdP"
LEM_OIDC_EMAIL_TRUSTED=true
LEM_AWS_HOSTED_ZONE_ID=ZLEMBUNDLETEST
LEM_ORIGIN_ACME_CNAME=lemhost-test.acme.lem.test
LEM_ORIGIN_SUFFIX_OWNED=
LEM_CP_PUBLIC_IP=$N.22
LEM_PRIVATE_DROP=
LEM_PLANS=
LEM_ABUSE_CONTACT=abuse@lem.test
LEM_ADMIN_DASHBOARD=on
LEM_ADMIN_RELAY_BUDGET=900GB
EOF
} >"$STAGE/cp.env"
{
  echo "LEM_ROLE=turn"
  common_env
  cat <<EOF
LEM_TURN_PUBLIC_IP=$N.30
LEM_TURN_PRIVATE_IP=$N.30
LEM_TURN_TOTAL_QUOTA=160
LEM_TURN_DENIED_PEERS=
LEM_TURN_ALLOWED_PEERS=$N.0-$N.255
LEM_BYTE_STOP_GB=900
LEM_WARN_PORT=9201
EOF
} >"$STAGE/turn.env"
setenv() { # file KEY value: replace one line of a variables file
  sed -i "s|^$2=.*|$2=$3|" "$1"
}

# vol PROJECT NAME: the project's named volume, created with compose's
# labels (so compose adopts it, and the teardown removes it).
vol() {
  local name="${1}_$2"
  docker volume inspect "$name" >/dev/null 2>&1 ||
    docker volume create --label "com.docker.compose.project=$1" --label "com.docker.compose.volume=$2" \
      --label "$LEM_LABEL=bundle" "$name" >/dev/null
  echo "$name"
}
# seed PROJECT NAME SRC UID:GID DIRMODE FILEMODE: the volume's content
# replaced by SRC's, as a tar stream (no bind mount), owned and moded.
seed() {
  local v
  v="$(vol "$1" "$2")"
  tar -C "$3" -cf - . | docker run --rm -i --network none --label "$LEM_LABEL=bundle" -v "$v:/dst" "$DEBIAN_IMAGE" \
    sh -c 'find /dst -mindepth 1 -delete && tar -xf - -C /dst --no-same-owner && chown -R "$1" /dst &&
      find /dst -type d -exec chmod "$2" {} + && find /dst -type f -exec chmod "$3" {} +' sh "$4" "$5" "$6"
}
# in_vol PROJECT NAME CMD...: a shell command on the volume, as root.
in_vol() {
  local v
  v="$(vol "$1" "$2")"
  shift 2
  docker run --rm -i --network none --label "$LEM_LABEL=bundle" -v "$v:/d" "$DEBIAN_IMAGE" sh -c "$@"
}

say "project $P on $N.0/24"
cp_x deploy/bin/lem-render iam-policy >"$STAGE/world-fakeaws/route53-acme-policy.json"
seed "$WORLD" fakeaws-etc "$STAGE/world-fakeaws" 0:0 0755 0644
cp_x deploy/bin/lem-render control-json >"$STAGE/cp-etc/control/control.json"
# Sharing is off unless LEM_SHARING=on, and on needs LEM_PLANS
# exactly free or unlimited and LEM_ABUSE_CONTACT set: lem-render refuses
# otherwise, naming what to set.
sharing_render() { # SHARING PLANS CONTACT: lem-render control-json under those three
  cp "$STAGE/cp.env" "$STAGE/sharing.env"
  sed -i '/^LEM_SHARING=/d; /^LEM_PLANS=/d; /^LEM_ABUSE_CONTACT=/d' "$STAGE/sharing.env"
  [ -z "$1" ] || echo "LEM_SHARING=$1" >>"$STAGE/sharing.env"
  [ -z "$2" ] || echo "LEM_PLANS=$2" >>"$STAGE/sharing.env"
  [ -z "$3" ] || echo "LEM_ABUSE_CONTACT=$3" >>"$STAGE/sharing.env"
  cp_x env LEM_ENV="$STAGE/sharing.env" deploy/bin/lem-render control-json 2>&1
}
out=""
grep -q '"sharing"' "$STAGE/cp-etc/control/control.json" && out+=" off-renders-sharing"
for plans in "" none bogus; do
  if r="$(sharing_render on "$plans" abuse@lem.test)"; then out+=" on-with-plans=${plans:-unset}-rendered"
  elif ! grep -q 'LEM_PLANS=free' <<<"$r" || ! grep -q 'LEM_PLANS=unlimited' <<<"$r"; then
    [ "$plans" = bogus ] || [ "$plans" = none ] || out+=" refusal-names-neither:${plans:-unset}"
  fi
done
if r="$(sharing_render on unlimited "")"; then out+=" on-without-contact-rendered"
elif ! grep -q 'LEM_ABUSE_CONTACT' <<<"$r"; then out+=" contact-refusal-unnamed"; fi
r="$(sharing_render on unlimited abuse@lem.test)" || out+=" on-unlimited-refused"
grep -q '"sharing": {"enabled": true}' <<<"$r" || out+=" on-without-sharing"
grep -q '"shares": "unlimited"' <<<"$r" || out+=" unlimited-not-unlimited"
r="$(sharing_render on free abuse@lem.test)" || out+=" on-free-refused"
grep -q '"sharing": {"enabled": true}' <<<"$r" || out+=" on-free-without-sharing"
r="$(sharing_render "" "" "")" || out+=" unset-refused"
grep -q '"plans"\|"sharing"' <<<"$r" && out+=" unset-renders-a-block"
if [ -z "$out" ]; then row "LEM_SHARING needs plans and a contact" "lem-render: off; on with each LEM_PLANS, no contact" "-" "pass"; else
  fail "LEM_SHARING:$out"; row "LEM_SHARING needs plans and a contact" "lem-render: off; on with each LEM_PLANS, no contact" "-" "FAIL"; fi
# Own tabs are off unless LEM_OWN_TABS=on, which renders its own
# line; any other value is refused, naming the variable and what it must
# be. On with the frames on the dashboard's site still renders (lem-control
# keeps them off and logs so), with a warning naming the frame domain.
own_tabs_render() { # VALUE SUFFIX: lem-render control-json under LEM_OWN_TABS=VALUE ("": unset), LEM_ORIGIN_SUFFIX=SUFFIX
  cp "$STAGE/cp.env" "$STAGE/own-tabs.env"
  sed -i '/^LEM_OWN_TABS=/d' "$STAGE/own-tabs.env"
  [ -z "$1" ] || echo "LEM_OWN_TABS=$1" >>"$STAGE/own-tabs.env"
  setenv "$STAGE/own-tabs.env" LEM_ORIGIN_SUFFIX "$2"
  cp_x env LEM_ENV="$STAGE/own-tabs.env" deploy/bin/lem-render control-json 2>"$STAGE/own-tabs.err"
}
out=""
grep -q '"own_tabs"' "$STAGE/cp-etc/control/control.json" && out+=" default-renders-own-tabs"
for v in "" off; do
  r="$(own_tabs_render "$v" lemhost.test)" || out+=" ${v:-unset}-refused"
  grep -q '"own_tabs"' <<<"$r" && out+=" ${v:-unset}-renders-own-tabs"
  [ ! -s "$STAGE/own-tabs.err" ] || out+=" ${v:-unset}-warns"
done
r="$(own_tabs_render on lemhost.test)" || out+=" on-refused"
grep -q '"own_tabs": {"enabled": true}' <<<"$r" || out+=" on-without-own-tabs"
docker run --rm -i --network none "$(image_of tools)" jq -e '.own_tabs.enabled == true and .sharing == null' <<<"$r" >/dev/null ||
  out+=" on-not-json-or-not-enabled"
[ ! -s "$STAGE/own-tabs.err" ] || out+=" cross-site-warns"
for v in 1 true yes ON enabled; do
  if own_tabs_render "$v" lemhost.test >/dev/null; then out+=" $v-rendered"
  elif ! grep -q 'LEM_OWN_TABS must be on or off' "$STAGE/own-tabs.err"; then out+=" $v-refusal-unnamed"; fi
done
r="$(own_tabs_render on u.lem.test)" || out+=" same-site-refused"
grep -q '"own_tabs": {"enabled": true}' <<<"$r" || out+=" same-site-without-own-tabs"
grep -q "warning: LEM_OWN_TABS=on.*dashboard's site.*frame-domain.md" "$STAGE/own-tabs.err" || out+=" same-site-silent"
own_tabs_render off u.lem.test >/dev/null || out+=" same-site-off-refused"
[ ! -s "$STAGE/own-tabs.err" ] || out+=" same-site-off-warns"
if [ -z "$out" ]; then row "LEM_OWN_TABS renders own_tabs" "lem-render: unset, off, on, bad values, same-site" "-" "pass"; else
  fail "LEM_OWN_TABS:$out"; row "LEM_OWN_TABS renders own_tabs" "lem-render: unset, off, on, bad values, same-site" "-" "FAIL"; fi
# LEM_PANES is retired: any value, or none, renders and renders
# nothing of it.
panes_render() { # VALUE: lem-render control-json under LEM_PANES=VALUE ("": unset)
  cp "$STAGE/cp.env" "$STAGE/panes.env"
  sed -i '/^LEM_PANES=/d' "$STAGE/panes.env"
  [ -z "$1" ] || echo "LEM_PANES=$1" >>"$STAGE/panes.env"
  cp_x env LEM_ENV="$STAGE/panes.env" deploy/bin/lem-render control-json 2>"$STAGE/panes.err"
}
out=""
grep -q '"panes"' "$STAGE/cp-etc/control/control.json" && out+=" default-renders-panes"
for v in "" off on maybe; do
  r="$(panes_render "$v")" || out+=" ${v:-unset}-refused"
  grep -q '"panes"' <<<"$r" && out+=" ${v:-unset}-renders-panes"
done
if [ -z "$out" ]; then row "LEM_PANES retired" "lem-render: unset, off, on, any value" "-" "pass"; else
  fail "LEM_PANES:$out"; row "LEM_PANES retired" "lem-render: unset, off, on, any value" "-" "FAIL"; fi
seed_cp_config() { seed "$CP" control-etc "$STAGE/cp-etc/control" 0:0 0755 0644; }
seed_cp_config
seed "$CP" nginx-conf deploy/nginx 0:0 0755 0644
seed "$CP" control-secrets "$STAGE/cp-secrets-control" 10001:10001 0700 0600
seed "$CP" control-data "$STAGE/empty" 10001:10001 0700 0600
seed "$CP" lego-secrets "$STAGE/cp-secrets-lego" 64101:64101 0700 0600
seed "$CP" lego-data "$STAGE/lego-empty" 64101:64101 0700 0600
seed "$CP" gate "$STAGE/gate-open" 0:0 0755 0644
# The admin socket directory, as lem-up makes /var/lib/lem/admin on a host
# with the dashboard on: 2750, lem-control's uid, and ADMIN_GID standing in
# for the lem-admin group (setgid: lem-control's socket and token get it).
# It is the volume's `admin` subdirectory, which lem-control mounts by
# subpath: without it, as without the host's directory, it cannot start.
ADMIN_GID=10900
admin_mkdir() { in_vol "$CP" admin-sock "mkdir -p /d/admin && chown 10001:$ADMIN_GID /d/admin && chmod 2750 /d/admin"; }
seed "$CP" admin-sock "$STAGE/empty" 0:0 0755 0600
admin_mkdir
seed "$TURN" turn-bundle deploy/turn 0:0 0755 0644
seed "$TURN" coturn-template deploy/coturn 0:0 0755 0644
seed "$TURN" nginx-conf deploy/nginx 0:0 0755 0644
seed "$TURN" turn-secrets "$STAGE/turn-secrets" 64534:64534 0700 0600
seed "$TURN" lego-data "$STAGE/lego-empty" 64534:64534 0700 0600
seed "$TURN" gate "$STAGE/gate-open" 0:0 0755 0644

# ---- the world -----------------------------------------------------------------------
say "starting the world (DNS and Route 53, pebble, the IdP)"
check_images up
"${WORLDC[@]}" up --detach --quiet-pull tools fakeaws pebble wedge idp
# The toolbox stays up for the whole run and each check execs into it:
# starting a container per check cost a second or more each, hundreds of
# times, and a container per check could not run two at once (its address
# is fixed).
"${WORLDC[@]}" run --detach --no-deps --name "$WORLD-tb" toolbox tail -f /dev/null >/dev/null
tb() { docker exec -i "$WORLD-tb" "$@"; }
for i in $(seq 1 240); do
  tb curl -fsS -o /dev/null --cacert /certs/world-ca.crt https://pebble.lem.test:14000/dir 2>/dev/null && break
  [ "$i" = 240 ] && { echo "bundle: pebble never answered" >&2; exit 1; }
  sleep 0.25
done

# ---- certificates: lego, as lem-renew runs it -----------------------------------------
say "certificates: lem-renew on the CP (DNS-01, Route 53) and the TURN instance (HTTP-01)"
if cp_x deploy/bin/lem-renew >"$OUT/renew-cp.log" 2>&1; then row "certificates (CP)" "lem-renew: DNS-01 via the scoped key" "-" "pass"; else
  cat "$OUT/renew-cp.log" >&2; fail "CP certificate"; row "certificates (CP)" "lem-renew: DNS-01 via the scoped key" "-" "FAIL"; exit 1; fi
if turn_x deploy/bin/lem-renew >"$OUT/renew-turn.log" 2>&1; then row "certificates (TURN)" "lem-renew: HTTP-01" "-" "pass"; else
  cat "$OUT/renew-turn.log" >&2; fail "TURN certificate"; row "certificates (TURN)" "lem-renew: HTTP-01" "-" "FAIL"; exit 1; fi
# Pebble's root joins the world's CA: what the machines and the probe trust.
tb sh -c 'curl -fsS --cacert /certs/world-ca.crt https://pebble.lem.test:15000/roots/0 >/tmp/root.pem &&
  cat /certs/world-ca.crt /tmp/root.pem >/certs/ca.crt.new && mv /certs/ca.crt.new /certs/ca.crt'

# The Route 53 calls lego made, as the fake decided them by the policy.
lego_calls="$("${WORLDC[@]}" exec -T fakeaws cat /logs/fakeaws.log | grep '"event":"iam.decision"' || true)"
if [ -n "$lego_calls" ] && ! grep -q '"allowed":false' <<<"$lego_calls" &&
  grep -q 'ChangeResourceRecordSets' <<<"$lego_calls"; then
  row "Route 53 policy (lego's needs)" "every call lego made allowed" "-" "pass"
  note "lego's Route 53 calls: $(grep -o '"action":"[^"]*"' <<<"$lego_calls" | sort | uniq -c | tr '\n' ' ')"
  grep -o '"route53:ChangeResourceRecordSetsActions":\[[^]]*\]' <<<"$lego_calls" | sort -u | sed 's/^/    /'
else
  fail "lego's Route 53 calls: $lego_calls"
  row "Route 53 policy (lego's needs)" "every call lego made allowed" "-" "FAIL"
fi

# ---- the stacks, as lem-up starts them --------------------------------------------------
say "starting the CP and TURN stacks (lem-up)"
cp_x deploy/bin/lem-up >"$OUT/up-cp.log" 2>&1 || { cat "$OUT/up-cp.log" >&2; exit 1; }
turn_x deploy/bin/lem-up >"$OUT/up-turn.log" 2>&1 || { cat "$OUT/up-turn.log" >&2; exit 1; }
wait_healthz() {
  local i err
  for i in $(seq 1 360); do
    err="$(tb curl -fsS -o /dev/null --cacert /certs/ca.crt https://app.lem.test/healthz 2>&1)" && return 0
    sleep 0.25
  done
  echo "bundle: https://app.lem.test/healthz never answered 200: $err" >&2
  return 1
}
# serial ADDRESS NAME: the serial of the certificate served on ADDRESS:443 for NAME.
serial() { tb sh -c "openssl s_client -connect $1:443 -servername $2 </dev/null 2>/dev/null | openssl x509 -noout -serial"; }
# fakeaws_ready: after a restart of fakeaws, its DNS answers (the name
# resolves) and its Route 53 answers HTTP, with the policy it read at start.
fakeaws_ready() {
  local i
  for i in $(seq 1 240); do
    tb curl -s -o /dev/null --max-time 2 http://fakeaws.lem.test:8080/ 2>/dev/null && return 0
    sleep 0.25
  done
  echo "bundle: fakeaws never answered after its restart" >&2
  return 1
}
# coturn_ready CONTAINER: coturn, since its container's last start, has
# finished setting up (its listeners and relay threads), as its log says.
coturn_ready() {
  local i since log=""
  for i in $(seq 1 240); do
    since="$(docker inspect --format '{{.State.StartedAt}}' "$1" 2>/dev/null)" &&
      log="$(docker logs --since "$since" "$1" 2>&1)" && grep -q 'Total auth threads' <<<"$log" && return 0
    sleep 0.25
  done
  echo "bundle: $1: coturn never finished starting: $(tail -n 3 <<<"$log")" >&2
  return 1
}
wait_healthz
# The CP's lem-up ran before the relay's: STUN did not answer, so it warned
# (naming what breaks) and started all the same.
if grep -q "WARNING: STUN at turn.lem.test:3478: no answer from $N.30: no terminal or app can connect from outside the machine's own network" "$OUT/up-cp.log"; then
  row "lem-up: the relay's STUN silent" "a WARNING naming it; the stack started" "-" "pass"
else
  fail "lem-up said nothing of STUN not answering: $(grep -i stun "$OUT/up-cp.log" || echo nothing)"
  row "lem-up: the relay's STUN silent" "a WARNING naming it; the stack started" "-" "FAIL"
fi
# coturn from the production entrypoint and template: running, the pinned
# version, and nothing in its log coturn warns about (TestCoturn's rule).
coturn_clean() {
  local log="" i version="${COTURN_IMAGE#*:}"
  version="${version%%@*}"
  for i in $(seq 1 30); do
    log="$(docker logs "$TURN-coturn-1" 2>&1 || true)"
    grep -q 'Coturn Version' <<<"$log" && break
    sleep 1
  done
  sleep 3
  [ "$(docker inspect --format '{{.State.Running}} {{.RestartCount}}' "$TURN-coturn-1")" = "true 0" ] ||
    { echo "coturn is not running steadily: $(tail -3 <<<"$log")"; return 1; }
  grep -q "Coturn Version Coturn-$version " <<<"$log" || { echo "coturn's log does not show $version"; return 1; }
  if grep -E 'Bad configuration format|CONFIG: Unknown argument|CONFIG ERROR|option is deprecated' <<<"$log"; then return 1; fi
}
if out="$(coturn_clean 2>&1)"; then row "coturn from the production template" "running, 4.19.2, no configuration warning" "-" "pass"
else fail "coturn: $out"; row "coturn from the production template" "running, 4.19.2, no configuration warning" "-" "FAIL"; fi

# ---- containment: the harness's own rules, on what Docker created --------------------------
say "checking containment"
containment() {
  local p id name bad=0 ids
  for net in "${WORLD}_world" "${CP}_edge"; do
    [ "$(docker network inspect --format '{{.Internal}}' "$net")" = true ] || { echo "containment: $net is not internal" >&2; bad=1; }
  done
  for p in "$WORLD" "$CP" "$TURN"; do
    ids="$(docker ps -q --filter "label=com.docker.compose.project=$p")"
    for id in $ids; do
      read -r name priv mode ports mounts < <(docker inspect --format \
        '{{.Name}} {{.HostConfig.Privileged}} {{.HostConfig.NetworkMode}} {{len .HostConfig.PortBindings}} {{range .Mounts}}{{.Type}},{{end}}' "$id")
      [ "$priv" = false ] || { echo "containment: $name is privileged" >&2; bad=1; }
      [ "$ports" = 0 ] || { echo "containment: $name publishes ports" >&2; bad=1; }
      case "$mode" in host) echo "containment: $name uses host networking" >&2; bad=1 ;; esac
      for m in ${mounts//,/ }; do
        case "$m" in volume | tmpfs) ;; *) echo "containment: $name has a $m mount" >&2; bad=1 ;; esac
      done
    done
  done
  return "$bad"
}
if containment; then note "containment: ok"; else fail "containment"; exit 1; fi

# ---- hardening: every container of both stacks ------------------------------------------------
# hardening PROJECT prints one line per violation; nothing means none.
hardening() {
  local id
  for id in $(docker ps -q --filter "label=com.docker.compose.project=$1"); do
    docker inspect --format '{{.Name}}|{{.HostConfig.ReadonlyRootfs}}|{{json .HostConfig.CapDrop}}|{{json .HostConfig.CapAdd}}|{{json .HostConfig.SecurityOpt}}|{{.Config.User}}|{{.HostConfig.Memory}}|{{.HostConfig.PidsLimit}}|{{.HostConfig.LogConfig.Type}}|{{index .HostConfig.LogConfig.Config "max-size"}}|{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.Privileged}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}},{{end}}|{{.Config.Labels}}' "$id"
  done | while IFS='|' read -r name ro capdrop capadd secopt user mem pids logtype logsize restart priv nets labels; do
    name="${name#/}"
    [ "$ro" = true ] || echo "read-only: $name has a writable root file system"
    [[ "$capdrop" == *'"ALL"'* ]] || echo "cap_drop: $name does not drop every capability ($capdrop)"
    # coturn's one capability: its image's binary carries it as a file
    # capability, and cannot be executed without it (deploy/turn/compose.yaml).
    case "$name:$capadd" in
      *-coturn-1:'["CAP_NET_BIND_SERVICE"]' | *-coturn-1:'["NET_BIND_SERVICE"]') ;;
      *:null | *:'[]') ;;
      *) echo "cap_add: $name adds $capadd" ;;
    esac
    # Every service, coturn included; a list that also holds
    # no-new-privileges:false is refused too.
    case "$secopt" in
      *'no-new-privileges:false'*) echo "no-new-privileges: $name may gain privileges ($secopt)" ;;
      *'"no-new-privileges"'* | *'"no-new-privileges:true"'*) ;;
      *) echo "no-new-privileges: $name may gain privileges ($secopt)" ;;
    esac
    case "$user" in "" | 0 | 0:* | root | root:*) echo "user: $name runs as root ($user)" ;; esac
    [ "${mem:-0}" -gt 0 ] || echo "mem_limit: $name has no memory limit"
    [ "${pids:-0}" -gt 0 ] || echo "pids_limit: $name has no process limit"
    [ "$logtype" = json-file ] && [ -n "$logsize" ] && [ "$logsize" != "<no value>" ] || echo "logging: $name's log is not rotated ($logtype $logsize)"
    [ "$restart" = unless-stopped ] || echo "restart: $name restarts $restart"
    [ "$priv" = false ] || echo "privileged: $name"
  done
}
# The production files themselves, without the test's override (in the
# test, nginx's, lem-control's and lego's outward networks are one): host
# networking for coturn alone, ports only where the bundle publishes them,
# lem-control on the edge and outbound networks only and alone on
# outbound (beside the STUN probe, which mounts and sets nothing), the
# edge holding nginx and lem-control only, no Docker socket,
# every image pinned by digest; lem-control's admin socket directory
# a bind mount of /var/lib/lem/admin at /run/lem-admin
# that is never created for it, in lem-control alone; no service
# bind-mounting anything from the host's /run (emptied at boot, when
# Docker restarts the containers without lem-up); lem-control publishing
# no port.
# STATIC_CP: the CP file to check; STATIC_CP_OVERRIDE: a file over it.
STATIC_CP=deploy/control/compose.yaml
STATIC_CP_OVERRIDE=
static_checks() {
  local f="$STAGE/static.json" hp
  # How this Compose writes create_host_path false and true: versions
  # differ (one omits false, another omits true), so control's mount is
  # compared with this one's own rendering of each.
  printf '%s\n' 'services:' '  p:' '    image: scratch' '    volumes:' \
    '      - { type: bind, source: /run/f, target: /run/f, bind: { create_host_path: false } }' \
    '      - { type: bind, source: /run/t, target: /run/t, bind: { create_host_path: true } }' >"$f.hp.yaml"
  hp="$(docker compose --project-name hostpath --file "$f.hp.yaml" config --format json |
    docker run --rm -i --network none "$(image_of tools)" jq -c '[.services.p.volumes[] | .bind // {}]')"
  docker compose --project-name static --project-directory deploy/control --file "$STATIC_CP" \
    ${STATIC_CP_OVERRIDE:+--file "$STATIC_CP_OVERRIDE"} \
    --env-file deploy/pins.env --env-file "$STAGE/cp.env" --profile acme --profile admin --profile probe config --format json >"$f.cp"
  docker compose --project-name static --project-directory deploy/turn --file deploy/turn/compose.yaml \
    --env-file deploy/pins.env --env-file "$STAGE/turn.env" --profile acme config --format json >"$f.turn"
  cat "$f.cp" "$f.turn" | docker run --rm -i --network none "$(image_of tools)" \
    jq -r --slurp --argjson hp "$hp" '
      def svc: .[] | .services | to_entries[];
      def on($n): [.[0].services | to_entries[] | select((.value.networks // {}) | has($n)) | .key] | sort;
      ([svc | select(.value.network_mode == "host") | .key] | if . != ["coturn"] then "host networking: \(.)" else empty end),
      ([svc | select(.value.ports != null) | "\(.key):\([.value.ports[].published] | sort | join(","))"] | sort |
        if . != ["lego:80", "nginx:443,80", "warn:9201"] then "published ports: \(.)" else empty end),
      ((.[0].services.control.networks // {} | keys | sort) | if . != ["edge", "outbound"] then "control networks: \(.)" else empty end),
      (on("outbound") | if . != ["control", "probe"] then "on the outbound network: \(.)" else empty end),
      (.[0].services.probe | if (.volumes // []) != [] or (.environment // {}) != {} then "probe: mounts or sets something" else empty end),
      (on("edge") | if . != ["control", "nginx"] then "on the edge network: \(.)" else empty end),
      (on("public") | if . != ["nginx"] then "on the public network: \(.)" else empty end),
      ([.[0].services.control.volumes[]? | select(.type == "bind" and .source == "/var/lib/lem/admin" and
          .target == "/run/lem-admin" and (.read_only // false) == false and (.bind // {}) == $hp[0])] |
        if length != 1 then "control: no /var/lib/lem/admin bind mount at /run/lem-admin (read-write, create_host_path false)"
        else empty end),
      (.[0] | .services | to_entries[] | .key as $k | .value.volumes[]? | select(.type == "bind") |
        select(.source | test("^/run(/|$)")) | "\($k) bind-mounts \(.source) from /run, which a reboot empties"),
      (if $hp[0] == $hp[1] then "this Compose writes create_host_path false and true alike: \($hp)" else empty end),
      (svc | select(.key != "control") | select([.value.volumes[]? | (.source // "" | test("^/var/lib/lem/admin")),
          (.target // "" | test("^/run/lem-admin"))] | any) |
        "the admin socket directory mounted in \(.key)"),
      (svc | select([.value.volumes[]? | .source // ""] | any(test("docker.sock"))) | "docker socket: \(.key)"),
      (svc | select(.value.image | test("@sha256:[0-9a-f]{64}$|^sha256:[0-9a-f]{64}$") | not) | "not pinned: \(.key) \(.value.image)"),
      (svc | select(.value.privileged == true) | "privileged: \(.key)")'
}
# Every host script the units and the runbook call is executable, in the
# repository's index too (a checkout or `git archive` keeps the index's
# mode); lem-common.sh and lem-deploy.sh are sourced, not run.
EXEC_DIR=deploy/bin
c_exec() {
  local f bad=0
  for f in "$EXEC_DIR"/lem-*; do
    case "${f##*/}" in lem-common.sh | lem-deploy.sh) continue ;; esac
    [ -x "$f" ] || { echo "not executable: $f"; bad=1; }
  done
  if [ "$EXEC_DIR" = deploy/bin ]; then
    while read -r mode path; do
      [ "$mode" = 100755 ] || { echo "not executable in git: $path"; bad=1; }
    done < <(git ls-files -s deploy/bin | awk '$4 !~ /lem-(common|deploy).sh$/ {print $1, $4}')
  fi
  return "$bad"
}
p_exec() { rm -rf "$PLANT_BIN" && cp -a deploy/bin "$PLANT_BIN" && chmod -x "$PLANT_BIN/lem-acme-account" && EXEC_DIR="$PLANT_BIN"; }
r_exec() { EXEC_DIR=deploy/bin; }

out="$(static_checks)"
if [ -z "$out" ]; then row "the production compose files" "coturn alone on host networking; ports; pins" "-" "pass"; else
  fail "$out"; row "the production compose files" "coturn alone on host networking; ports; pins" "-" "FAIL"; fi
out="$(hardening "$CP"; hardening "$TURN")"
if [ -z "$out" ]; then row "container hardening (all)" "inspect every container" "-" "pass"; else
  fail "$out"; row "container hardening (all)" "inspect every container" "-" "FAIL"; fi

# ---- secrets: never in an image, a compose file or a container's settings -----------------------
# scan_secrets prints where a secret value was found.
# Counted, never `grep -q`: an early exit would end the writer with SIGPIPE,
# and under pipefail the pipeline would report the find as a failure.
scan_secrets() {
  local s f id img found=""
  local grep_args=()
  for s in "${SECRETS[@]}"; do grep_args+=(-e "$s"); done
  hits() { grep -caF "${grep_args[@]}" || true; }
  for f in deploy/control/compose.yaml deploy/turn/compose.yaml deploy/test/cp.yaml deploy/test/turn.yaml \
    deploy/pins.env "$STAGE/cp.env" "$STAGE/turn.env" "$STAGE/cp-etc/control/control.json" "$STAGE/world-fakeaws/route53-acme-policy.json"; do
    [ "$(hits <"$f")" = 0 ] || found="$found compose-or-config:$f"
  done
  [ "$({ "${CPC[@]}" --profile acme --profile admin config; "${TURNC[@]}" --profile acme config; } 2>/dev/null | hits)" = 0 ] ||
    found="$found compose-config"
  for id in $(docker ps -aq --filter "label=com.docker.compose.project=$CP") $(docker ps -aq --filter "label=com.docker.compose.project=$TURN"); do
    [ "$(docker inspect --format '{{json .Config}}{{json .HostConfig.Binds}}' "$id" | hits)" = 0 ] ||
      found="$found container:$(docker inspect --format '{{.Name}}' "$id")"
  done
  for img in "$@"; do
    [ -n "$img" ] || continue
    [ "$({ docker image inspect "$img"; docker history --no-trunc "$img"; docker image save "$img"; } 2>/dev/null | hits)" = 0 ] ||
      found="$found image:$img"
  done
  echo "$found"
}
IMAGES_DEPLOYED=("$CONTROL_IMAGE" "$NGINX_IMAGE" "$LEGO_IMAGE" "$COTURN_IMAGE")
out="$(scan_secrets "${IMAGES_DEPLOYED[@]}")"
if [ -z "$out" ]; then row "no secret in images or compose" "grep every layer, file, config, container" "-" "pass"; else
  fail "secrets found:$out"; row "no secret in images or compose" "grep every layer, file, config, container" "-" "FAIL"; fi

# secret_modes prints every secret file that is not 0600 and its reader's.
secret_modes() {
  "${CPC[@]}" exec -T control sh -c 'stat -c "%a %u %n" /run/secrets/* /var/lib/lem-control/permit-signing.key' | awk '$1 != "600" || $2 != "10001"'
  "${CPC[@]}" exec -T nginx sh -c 'stat -c "%a %u %n" /etc/nginx/tls/cp.key' | awk '$1 != "600" || $2 != "64101"'
  "${CPC[@]}" --progress quiet --profile acme run --rm --no-deps -T --entrypoint sh lego -c 'stat -c "%a %u %n" /run/secrets/aws-credentials /data/certificates/cp.key' |
    awk '$1 != "600" || $2 != "64101"'
  "${TURNC[@]}" exec -T coturn sh -c 'stat -c "%a %u %n" /run/secrets/turn-secret /etc/coturn/tls/turn.key /tmp/turnserver.conf' |
    awk '$1 != "600" || $2 != "64534"'
}
out="$(secret_modes 2>&1 || true)"
if [ -z "$out" ]; then row "secret files 0600, their reader's" "stat in each container" "-" "pass"; else
  fail "secret modes: $out"; row "secret files 0600, their reader's" "stat in each container" "-" "FAIL"; fi

# ---- the owner allows the test's users, with the bundle's lem-admin --------------------------------
say "lem-admin allow (the owner, before anyone signs in)"
for u in alice@lem.test bob@lem.test; do cp_x deploy/bin/lem-admin allow idp "$u" >>"$OUT/admin.log"; done

# ---- the probe ------------------------------------------------------------------------------------
# serve_requests answers the probe's harness requests (e2e/probe Ask) until
# the probe exits. It waits on the container a second at a time, so a probe
# run that ends at once is seen at once (most take a fraction of a second).
# fakeaws's container is reached with docker exec, not compose's (which
# costs a second a call).
serve_requests() {
  local req id action res fa="$WORLD-fakeaws-1"
  while [ "$(docker inspect --format '{{.State.Running}}' "$WORLD-$PROBE_SVC" 2>/dev/null)" = true ]; do
    timeout 1 docker wait "$WORLD-$PROBE_SVC" >/dev/null 2>&1 && break
    for req in $(docker exec "$fa" sh -c 'cd /logs/ctl 2>/dev/null && ls *.req 2>/dev/null' || true); do
      id="${req%.req}"
      action="$(docker exec "$fa" cat "/logs/ctl/$req" | tr -d '\r\n')"
      case "$action" in
        "bundle snapshot") say "asked: $action"; if snapshot >>"$OUT/snapshot.log" 2>&1; then res=ok; else res=failed; fi ;;
        *) res="refused: not on the list" ;;
      esac
      docker exec "$fa" sh -c 'echo "$1" >"/logs/ctl/$2.done" && rm -f "/logs/ctl/$3"' sh "$res" "$id" "$req"
    done
  done
}
# probe NAME [ENV=value...] -- TEST-ARGS: one probe run; its log in
# $OUT/probe-NAME.log; its exit status.
# PROBE_SVC: the world's probe service it runs as (probe2 for a lane that
# probes while the main line does: another address and container name).
PROBE_SVC=probe
probe() {
  local name="$1" envs=() code
  shift
  while [ "$1" != -- ]; do envs+=(-e "$1"); shift; done
  shift
  check_images "probe $name"
  docker rm -f "$WORLD-$PROBE_SVC" >/dev/null 2>&1 || true
  "${WORLDC[@]}" run --detach --no-deps --name "$WORLD-$PROBE_SVC" "${envs[@]}" "$PROBE_SVC" -test.v -test.timeout 20m "$@" >/dev/null
  serve_requests
  code="$(docker inspect --format '{{.State.ExitCode}}' "$WORLD-$PROBE_SVC")"
  docker logs "$WORLD-$PROBE_SVC" >"$OUT/probe-$name.log" 2>&1
  docker rm -f "$WORLD-$PROBE_SVC" >/dev/null 2>&1
  return "$code"
}
# verdict NAME TEST: pass or FAIL for one (sub)test in probe-NAME.log.
verdict() {
  if grep -qE -- "^ *--- PASS: $2( |$)" "$OUT/probe-$1.log"; then echo pass
  elif grep -qE -- "^ *--- FAIL: $2( |$)" "$OUT/probe-$1.log"; then echo FAIL
  else echo "not run"; fi
}

say "the machines enrol; the main probe run"
check_images machines
"${WORLDC[@]}" --profile machines up --detach --quiet-pull a-tmux a-engine a-app b-tmux b-engine b-app
MAIN='^(TestSignIn|TestEnrollmentAndMachinesOnline|TestTerminals|TestBundleTLS|TestBundleHeaders|TestBundleSignUp|TestBundleRelayDeniesInward)$'
probe main -- -test.run "$MAIN" || fail "the main probe run (probe-main.log)"
grep -E -- '--- (PASS|FAIL|SKIP)' "$OUT/probe-main.log" | sed 's/^/    /'
for t in TestSignIn TestEnrollmentAndMachinesOnline "TestTerminals/a/relay" "TestTerminals/b/relay" "TestTerminals/a/auto"; do
  row "baseline through the bundle" "$t" "-" "$(verdict main "$t")"
done

# Driver-side checks on what the main run did.
query_in_log() { "${CPC[@]}" logs nginx 2>/dev/null | grep -c LEMQUERYMARK || true; }
callback_in_log() { "${CPC[@]}" logs nginx 2>/dev/null | grep -c '"path":"/auth/callback/idp"' || true; }
if [ "$(query_in_log)" = 0 ] && [ "$(callback_in_log)" -gt 0 ]; then row "access log: no query string" "nginx log after a callback with ?code=" "-" "pass"
else fail "nginx's access log shows a query string (or no callback at all)"; row "access log: no query string" "nginx log after a callback with ?code=" "-" "FAIL"; fi
if [ "$(cp_x deploy/bin/lem-admin list 2>/dev/null | grep -cw carol || true)" = 0 ]; then row "signup allowlist: no row" "lem-admin list after carol's refusal" "-" "pass"
else fail "carol has a users row"; row "signup allowlist: no row" "lem-admin list after carol's refusal" "-" "FAIL"; fi
probe healthz BUNDLE_HEALTHZ=200 LEM_E2E_HEALTHZ=200 -- -test.run '^TestBundleHealthz$' || fail "healthz 200"

# The forbidden Route 53 changes, with lego's key, refused by the policy.
# r53 FROM METHOD PATH [BODY] → HTTP status of one Route 53 call made with
# lego's key: FROM "lego" is lego's own address (the policy's aws:SourceIp:
# the CP's static IP), "elsewhere" the toolbox's. Run only while lego is
# not (its address is free).
r53() {
  local from="$1" method="$2" path="$3" body="${4:-}" curl
  curl=(curl -s -o /dev/null -w '%{http_code}' -X "$method"
    -H "Authorization: AWS4-HMAC-SHA256 Credential=$AWS_KEY_ID/20261129/us-east-1/route53/aws4_request, SignedHeaders=host, Signature=00")
  [ -z "$body" ] || curl+=(--data "$body")
  curl+=("http://fakeaws.lem.test:8080$path")
  if [ "$from" = lego ]; then
    docker run --rm --network "${WORLD}_world" --ip "$N.22" --dns "$N.2" --dns-search . --label "$LEM_LABEL=bundle" \
      "$(image_of tools)" "${curl[@]}"
  else
    tb "${curl[@]}"
  fi
}
r53_change() { # FROM ACTION NAME TYPE VALUE
  r53 "$1" POST /2013-04-01/hostedzone/ZLEMBUNDLETEST/rrset/ "<?xml version=\"1.0\"?><ChangeResourceRecordSetsRequest xmlns=\"https://route53.amazonaws.com/doc/2013-04-01/\"><ChangeBatch><Changes><Change><Action>$2</Action><ResourceRecordSet><Name>$3</Name><Type>$4</Type><TTL>60</TTL><ResourceRecords><ResourceRecord><Value>$5</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></Change></Changes></ChangeBatch></ChangeResourceRecordSetsRequest>"
}
# Each forbidden call is refused by one condition alone: the others hold
# (from lego's address, so the source condition holds too).
r53_types() { [ "$(r53_change lego UPSERT _acme-challenge.app.lem.test. A 192.0.2.66)" = 403 ]; }
r53_names() { [ "$(r53_change lego UPSERT _acme-challenge.turn.lem.test. TXT '"x"')" = 403 ]; }
r53_actions() { [ "$(r53_change lego CREATE _acme-challenge.app.lem.test. TXT '"x"')" = 403 ]; }
# A change lego may make, from anywhere but the CP's address: refused.
r53_source() { [ "$(r53_change lego UPSERT _acme-challenge.app.lem.test. TXT '"x"')" = 200 ] &&
  [ "$(r53_change elsewhere UPSERT _acme-challenge.app.lem.test. TXT '"x"')" = 403 ]; }
# The zone lookup (every zone in the account): not allowed at all.
r53_lookup() { [ "$(r53 lego GET '/2013-04-01/hostedzonesbyname?dnsname=lem.test')" = 403 ]; }

# ---- plants: each control's check must fail with its defect, and pass again -----------------------
# plant CONTROL CHECK-NAME DEFECT PLANT-FN RESTORE-FN CHECK-FN
# CHECK-FN succeeds when the control holds.
# PLANT_NO_BEFORE=1: no run before the plant, for a slow check whose restore
# puts back exactly the state it started from (the restored run is then the
# same check of the same configuration); with BUNDLE_SKIP_PLANTS it runs.
# PLANT_HOLD=1: the plant is not restored at once but held, its planted
# check seen; plants_restored then restores every held plant at once and
# runs each one's restored check (PLANT_AFTER: that check, CHECK-FN if
# unset). Only for plants that each start from a fresh copy of what they
# change, never from the plant before: the one restore then puts back what
# each plant's own restore would have.
# PLANT_HOLD=check: the plant is restored at once, as usual, and only its
# restored check is held, for plants whose restores each put back the same
# state: one run of a check that several held plants share answers for each.
HELD=()
declare -A MEMO=()
plant() {
  local control="$1" check="$2" defect="$3" plantf="$4" restoref="$5" checkf="$6" before after during t0=$SECONDS
  if [ -n "${PLANT_NO_BEFORE:-}" ] && [ -z "${BUNDLE_SKIP_PLANTS:-}" ]; then before="not run"
  elif "$checkf" >>"$PLOG" 2>&1; then before=pass; else before=FAIL; fi
  if [ -n "${BUNDLE_SKIP_PLANTS:-}" ]; then
    row "$control" "$check" "(plants skipped)" "$before"
    [ "$before" = pass ] || fail "$control: $check"
    return
  fi
  echo "--- plant: $control: $defect" >>"$PLOG"
  "$plantf" >>"$PLOG" 2>&1 || { fail "$control: planting failed"; row "$control" "$check" "$defect" "PLANT FAILED"; "$restoref" >>"$PLOG" 2>&1; return; }
  if "$checkf" >>"$PLOG" 2>&1; then during=pass; else during=FAIL; fi
  if [ "${PLANT_HOLD:-}" = check ]; then
    "$restoref" >>"$PLOG" 2>&1 || fail "$control: restoring failed"
  fi
  if [ -n "${PLANT_HOLD:-}" ]; then
    HELD+=("$control"$'\x1f'"$check"$'\x1f'"$defect"$'\x1f'"$before"$'\x1f'"$during"$'\x1f'"${PLANT_AFTER:-$checkf}")
    echo "--- held, planted $during ($((SECONDS - t0)) s): $control" >>"$PLOG"
    return
  fi
  "$restoref" >>"$PLOG" 2>&1 || fail "$control: restoring failed"
  if "$checkf" >>"$PLOG" 2>&1; then after=pass; else after=FAIL; fi
  plant_row "$control" "$check" "$defect" "$before" "$during" "$after"
  echo "--- done ($((SECONDS - t0)) s): $control" >>"$PLOG"
}
plant_row() { # CONTROL CHECK DEFECT BEFORE DURING AFTER
  local verdict="before $4, planted $5, restored $6"
  if { [ "$4" = pass ] || [ "$4" = "not run" ]; } && [ "$5" = FAIL ] && [ "$6" = pass ]; then
    row "$1" "$2" "$3" "ok ($verdict)"
  else
    fail "$1: $2: $verdict"
    row "$1" "$2" "$3" "WRONG ($verdict)"
  fi
}
# plants_restored RESTORE-FN: every held plant restored by one RESTORE-FN
# (":" when PLANT_HOLD=check restored each already), then each one's
# restored check; a probe run these checks share (the same test and
# environment, check_probe) runs once for all of them, and so does a check
# that several of them name.
plants_restored() {
  local restoref="$1" e control check defect before during afterf after t0=$SECONDS
  local -A seen=()
  [ "${#HELD[@]}" -gt 0 ] || return 0
  echo "--- restoring ${#HELD[@]} held plants at once" >>"$PLOG"
  "$restoref" >>"$PLOG" 2>&1 || fail "restoring the held plants failed"
  MEMO=()
  PROBE_MEMO=1
  for e in "${HELD[@]}"; do
    IFS=$'\x1f' read -r control check defect before during afterf <<<"$e"
    if [ -z "${seen[$afterf]:-}" ]; then
      # shellcheck disable=SC2086 # the check and its arguments
      if $afterf >>"$PLOG" 2>&1; then seen[$afterf]=pass; else seen[$afterf]=FAIL; fi
    fi
    after="${seen[$afterf]}"
    plant_row "$control" "$check" "$defect" "$before" "$during" "$after"
  done
  PROBE_MEMO=""
  MEMO=()
  HELD=()
  echo "--- restored checks done ($((SECONDS - t0)) s)" >>"$PLOG"
}
# A probe subtest as a check function: check_probe NAME RUN-REGEX SUBTEST [ENV...]
# Under plants_restored, a run of the same test with the same environment
# since the restore answers for this one (its log copied to this name).
check_probe() {
  local name="$1" run="$2" sub="$3" key
  shift 3
  key="$run $*"
  if [ -n "${PROBE_MEMO:-}" ] && [ -n "${MEMO[$key]:-}" ]; then
    [ "${MEMO[$key]}" = "$name" ] || cp "$OUT/probe-${MEMO[$key]}.log" "$OUT/probe-$name.log"
  else
    probe "$name" "$@" -- -test.run "$run" >/dev/null 2>&1 || true
    [ -z "${PROBE_MEMO:-}" ] || MEMO[$key]="$name"
  fi
  [ "$(verdict "$name" "$sub")" = pass ]
}

# nginx: a planted copy of deploy/nginx, seeded into the volume, nginx restarted.
# restart_nginx: nginx restarted with 2 s, not Docker's 10, to finish what it
# serves: the engines' WebSockets never end by themselves, so a graceful stop
# waited out the whole 10 s whenever they were connected.
restart_nginx() { "${CPC[@]}" restart --timeout 2 nginx >/dev/null; }
nginx_plant() { # sed-expression file
  rm -rf "$STAGE/plant/nginx"
  cp -r deploy/nginx "$STAGE/plant/nginx"
  sed -i "$1" "$STAGE/plant/nginx/$2"
  if cmp -s "deploy/nginx/$2" "$STAGE/plant/nginx/$2"; then echo "plant: $1 changed nothing in $2"; return 1; fi
  seed "$CP" nginx-conf "$STAGE/plant/nginx" 0:0 0755 0644
  restart_nginx
  # Serving again (no plant here touches /healthz's answer while no warning holds).
  wait_healthz
}
nginx_restore() {
  seed "$CP" nginx-conf deploy/nginx 0:0 0755 0644
  restart_nginx
  wait_healthz
}
T=deploy/nginx/templates/lem.conf.template
p_hsts() { nginx_plant '/Strict-Transport-Security/d' templates/lem.conf.template; }
p_reject() { nginx_plant '/ssl_reject_handshake on;/d' templates/lem.conf.template; }
p_xfo() { nginx_plant 's|^\(    add_header Strict-Transport-Security.*\)$|\1\n    add_header X-Frame-Options DENY always;|' templates/lem.conf.template; }
p_redirect() { nginx_plant '0,/return 444;/s|return 444;|return 301 https://${LEM_APP_HOST}$request_uri;|' templates/lem.conf.template; }
p_tls() { nginx_plant 's|ssl_protocols TLSv1.2 TLSv1.3;|ssl_protocols TLSv1 TLSv1.1 TLSv1.2 TLSv1.3;\nssl_conf_command MinProtocol TLSv1;\nssl_ciphers DEFAULT:@SECLEVEL=0;|; /^ssl_ciphers ECDHE/d' templates/lem.conf.template; }
p_log() { nginx_plant 's|"path":"$uri"|"path":"$request_uri"|' nginx.conf; }
p_healthz() { nginx_plant '/if (-f \/run\/lem\/warning)/,+2d' templates/lem.conf.template; }
p_limit() { nginx_plant '/limit_req zone=/d' templates/lem.conf.template; }
p_host() { nginx_plant 's|proxy_set_header Host $http_host;|proxy_set_header Host $host;|' lem-proxy.inc; }
p_realip() { nginx_plant '/proxy_set_header X-Real-IP/d' lem-proxy.inc; }
p_cookie() { nginx_plant '/proxy_set_header Cookie "";/d' templates/lem.conf.template; }
p_headers() { nginx_plant 's|large_client_header_buffers 2 1m;|large_client_header_buffers 8 64k;|' templates/lem.conf.template; }
p_origin() { nginx_plant 's|^proxy_redirect off;|proxy_redirect off;\nproxy_set_header Origin "https://app.lem.test";|' lem-proxy.inc; }
p_timeout() { nginx_plant 's|proxy_read_timeout 3600s;|proxy_read_timeout 60s;|' lem-proxy.inc; }

c_hsts() { check_probe hsts '^TestBundleHeaders$' 'TestBundleHeaders/hsts-app' && [ "$(verdict hsts TestBundleHeaders/hsts-label)" = pass ]; }
c_reject() { check_probe reject '^TestBundleTLS$' 'TestBundleTLS/reject-unknown-name'; }
c_tls() { check_probe tls '^TestBundleTLS$' 'TestBundleTLS/protocols'; }
c_xfo() { check_probe xfo '^TestBundleHeaders$' 'TestBundleHeaders/cp-headers-unchanged'; }
c_redirect() { check_probe redirect '^TestBundleHeaders$' 'TestBundleHeaders/redirect-app-only'; }
c_log() {
  local before
  before="$(query_in_log)"
  probe logmark -- -test.run '^TestBundleHeaders$/^query-mark$' >/dev/null 2>&1 || true
  [ "$(query_in_log)" = "$before" ]
}
c_limit() { check_probe limit '^TestBundleRateLimit$' 'TestBundleRateLimit'; }

# A planted copy of deploy/bin: SCRIPT with the lines matching PATTERN deleted.
bin_plant() { # script pattern
  rm -rf "$PLANT_BIN" && cp -r deploy/bin "$PLANT_BIN"
  # The line replaced by a no-op, so the script still parses.
  sed -i "s/^\\( *\\).*$2.*\$/\\1:/" "$PLANT_BIN/$1"
  if cmp -s "deploy/bin/$1" "$PLANT_BIN/$1"; then echo "plant: /$2/ matched nothing in $1"; return 1; fi
}
# A planted copy of deploy/bin: SCRIPT with the sed program SED applied.
bin_sed() { # script sed-program
  rm -rf "$PLANT_BIN" && cp -r deploy/bin "$PLANT_BIN"
  sed -i "$2" "$PLANT_BIN/$1"
  if cmp -s "deploy/bin/$1" "$PLANT_BIN/$1"; then echo "plant: $2 changed nothing in $1"; return 1; fi
}

# ---- lanes: sections at the same time ----------------------------------------------------------------
# lane NAME FUNCTION: FUNCTION in the background, for a section that shares
# nothing with what runs meanwhile (each says why); its output, its rows
# and its plants' log are kept apart until lane_join NAME adds them here.
lane() {
  (
    RESULTS="$OUT/plants-$1.txt" PLOG="$OUT/plants-$1.log" PLANT_BIN="$STAGE/plant-$1/bin" rc=0
    : >"$RESULTS"
    mkdir -p "$STAGE/plant-$1"
    "$2"
    exit "$rc"
  ) >"$OUT/lane-$1.log" 2>&1 &
  LANE_PID[$1]=$!
  say "started in the background: lane $1"
}
lane_join() {
  local st=0
  wait "${LANE_PID[$1]}" || st=$?
  unset "LANE_PID[$1]"
  say "lane $1 (run in the background; lane-$1.log, plants-$1.log):"
  sed 's/^/  | /' "$OUT/lane-$1.log"
  cat "$OUT/plants-$1.txt" >>"$RESULTS"
  [ "$st" = 0 ] || fail "lane $1 failed (lane-$1.log)"
}

# ==== half 1 (BUNDLE_PART=1): the release image, nginx, the terminator, hardening, secrets,
# the admin dashboard, sign-up, the CP's self-check, Route 53, coturn ========================
if part 1; then
say "plants: the host scripts"
plant "host scripts executable" "every deploy/bin/lem-* +x, on disk and in git" "lem-acme-account without +x" p_exec r_exec c_exec

# ---- the lem-control image from the signed release ----------------------
say "the release image"
c_release_bits() {
  local c v m
  c="$(git -C "$RELSRC" rev-parse HEAD)"
  v="$(docker run --rm --network none --label "$LEM_LABEL=bundle" "$CONTROL_IMAGE" lem-control version)"
  [ "$v" = "lem-control $RELV (commit $c)" ] || { echo "the image's lem-control says: $v"; return 1; }
  m="$(docker image inspect --format '{{index .Config.Labels "org.lem.release.manifest-sha256"}}' "$CONTROL_IMAGE")"
  [ "$m" = "$(sha256sum <"$REL/good/lem-release.txt" | cut -d' ' -f1)" ] || { echo "manifest label $m"; return 1; }
  # The admin pages: the release tarball's share/admin, in the image.
  docker run --rm --network none --label "$LEM_LABEL=bundle" --entrypoint sh "$CONTROL_IMAGE" \
    -c 'test -f /usr/share/lem-control/admin/admin.html' || { echo "the release image has no admin pages"; return 1; }
  [ "$(docker inspect --format '{{.Image}}' "$CP-control-1")" = "$CONTROL_IMAGE" ]
}
if c_release_bits >>"$PLOG" 2>&1; then
  row "release image: the signed bits" "lem-control version, manifest label, admin pages; the CP runs it" "-" "pass"
else
  fail "the CP does not run the signed release's lem-control"
  row "release image: the signed bits" "lem-control version, manifest label, admin pages; the CP runs it" "-" "FAIL"
fi

# ---- beside the rest of half 1: what uses none of its stacks ---------------------------------------
# The release plants (lem-build-image on the ceremony tree), coturn's
# entrypoint (the pinned coturn image, run alone) and coturn's peer policy
# and the host firewall (deploy/test/peers.yaml: a project and a network
# of their own) run in the background while the rest of half 1 works on
# the world, CP and TURN stacks: none of them uses those stacks, the
# probe's address, the toolbox or a file the rest changes.
lane_b1() {
say "plants: the release image"
# Each hostile release refused by the verification itself (its message),
# and no image written. LEM_ALLOW_DIRTY lets the plant's changed
# Dockerfile.release be used; the commit check still applies.
c_release_refuses() {
  local names=(unsigned tampered wrong-key) wants=("lem-release.txt.minisig" "does not match" "does not trust") i log
  for i in 0 1 2; do
    log="$OUT/release-refused-${names[$i]}.log"
    rm -f "$STAGE/refused.tar.gz"
    if LEM_ALLOW_DIRTY=1 release_image "$REL/${names[$i]}" "$STAGE/refused.tar.gz" --progress plain \
      --label "org.lem.bundle-plant=$P" >"$log" 2>&1; then
      echo "lem-build-image --release accepted the ${names[$i]} release"
      rm -f "$STAGE/refused.tar.gz"
      return 1
    fi
    [ ! -e "$STAGE/refused.tar.gz" ] || { echo "a refused build wrote an image"; return 1; }
    grep -qF -- "${wants[$i]}" "$log" || { echo "${names[$i]}: refused, but not by the verification: $(tail -n 3 "$log")"; return 1; }
  done
}
p_relverify() {
  sed -i '/lem-release verify -pinned \/release;/d' "$RELSRC/deploy/control/Dockerfile.release"
  ! git -C "$RELSRC" diff --quiet -- deploy/control/Dockerfile.release
}
r_relverify() { git -C "$RELSRC" checkout -q -- deploy/control/Dockerfile.release; }
plant "release image: only a verified release" "unsigned, tampered, wrong-key: refused" "Dockerfile.release without lem-release verify" p_relverify r_relverify c_release_refuses
# The release's tag must name the manifest's commit: refused with no
# tag v0.1.0, and with v0.1.0 on another commit; the good release is built only with the right tag.
c_release_tag() {
  local c other log="$OUT/release-tag.log" rc=0 case
  c="$(git -C "$RELSRC" rev-parse HEAD)"
  other="$(git -C "$RELSRC" -c user.name=bundle -c user.email=bundle@lem.test commit-tree -m "another commit" "$c^{tree}")"
  for case in missing other; do
    git -C "$RELSRC" tag -d v0.1.0 >/dev/null 2>&1
    [ "$case" = other ] && git -C "$RELSRC" tag v0.1.0 "$other"
    rm -f "$STAGE/refused.tar.gz"
    if LEM_ALLOW_DIRTY=1 release_image "$REL/good" "$STAGE/refused.tar.gz" --progress quiet \
      --label "org.lem.bundle-plant=$P" >"$log" 2>&1; then
      echo "lem-build-image --release accepted the release with its tag $case"
      rc=1
    elif ! grep -q "REFUSED: the tag v0.1.0 names" "$log"; then
      echo "tag $case: refused, but not by the tag check: $(tail -n 2 "$log")"
      rc=1
    fi
    rm -f "$STAGE/refused.tar.gz"
  done
  git -C "$RELSRC" tag -f v0.1.0 "$c" >/dev/null 2>&1
  return "$rc"
}
p_reltag() {
  sed -i 's/^\( *\)die "REFUSED: the tag v.*$/\1:/' "$RELSRC/deploy/bin/lem-build-image"
  ! git -C "$RELSRC" diff --quiet -- deploy/bin/lem-build-image
}
r_reltag() { git -C "$RELSRC" checkout -q -- deploy/bin/lem-build-image; }
plant "release image: the release's own tag" "tag v0.1.0 missing, or on another commit: refused" "lem-build-image without the tag check" p_reltag r_reltag c_release_tag

# ---- coturn's entrypoint: no range coturn would read as unbounded -------------------------------------
# coturn 4.19.2 reads an all-zero end of a range as "no bound" on that side
# and orders every IPv4 address below every IPv6 one, so ::-::1,
# 0.0.0.0-0.0.0.0, 10.0.0.0-0.0.0.0 or 10.0.0.0-::1 each match far more than
# they say (in LEM_TURN_ALLOWED_PEERS: every private network). And it allows
# external-ip's private part by itself: 0.0.0.0 there allows every peer. The
# entrypoint refuses each at start, before it reads anything else; it is run
# here in the pinned coturn image with the variable under test (the script on
# stdin), and each form's refusal must name its reason.
EP=deploy/turn/coturn-entrypoint.sh
ep_try() { # VAR=VALUE: the entrypoint's last line
  local -a env=(-e LEM_TURN_REALM=turn.lem.test -e LEM_TURN_PUBLIC_IP=203.0.113.10 -e LEM_TURN_PRIVATE_IP=10.0.0.5)
  docker run --rm -i --network none --label "$LEM_LABEL=bundle" --entrypoint sh "${env[@]}" -e "$1" \
    "$COTURN_IMAGE" -s -- /etc/lem-coturn/turnserver.conf <"$EP" 2>&1 | tail -n 1
}
# ep_refuses MESSAGE VAR=VALUE...: each refused, saying MESSAGE.
ep_refuses() {
  local want="$1" v out bad=0
  shift
  for v in "$@"; do
    out="$(ep_try "$v")"
    grep -qF -- "$want" <<<"$out" || { echo "$v: not refused for '$want': $out"; bad=1; }
  done
  return "$bad"
}
c_ep_zero() { ep_refuses "which coturn reads as no bound" LEM_TURN_ALLOWED_PEERS=::-::1 LEM_TURN_ALLOWED_PEERS=0.0.0.0-0.0.0.0 \
  LEM_TURN_ALLOWED_PEERS=10.0.0.0-0.0.0.0 LEM_TURN_DENIED_PEERS=1::-0:0:0:0:0:0:0:0 LEM_TURN_ALLOWED_PEERS=::0.0.0.0-::1; }
c_ep_family() { ep_refuses "two families" LEM_TURN_DENIED_PEERS=10.0.0.0-::1 LEM_TURN_ALLOWED_PEERS=::1-10.0.0.0; }
c_ep_order() { ep_refuses "first address is above its last" LEM_TURN_ALLOWED_PEERS=10.0.0.9-10.0.0.1 \
  LEM_TURN_DENIED_PEERS=2001:db8::2-2001:db8::1; }
c_ep_ipzero() { ep_refuses "which coturn reads as any address" LEM_TURN_PRIVATE_IP=0.0.0.0 LEM_TURN_PUBLIC_IP=0.0.0.0; }
# What a deployment writes still gets past the checks (to the secret file,
# which this run has none of).
c_ep_accepts() {
  local v out bad=0
  for v in LEM_TURN_DENIED_PEERS=10.0.0.0-10.255.255.255 LEM_TURN_ALLOWED_PEERS=172.30.1.0-172.30.1.255 \
    LEM_TURN_ALLOWED_PEERS=10.1.2.3-10.1.2.3 LEM_TURN_DENIED_PEERS=64:ff9b::-64:ff9b::ffff:ffff \
    LEM_TURN_DENIED_PEERS=2001:db8::-2001:db8:ffff:ffff:ffff:ffff:ffff:ffff LEM_TURN_DENIED_PEERS=fe80::-FEBF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF \
    LEM_TURN_DENIED_PEERS=::1-::1; do
    out="$(ep_try "$v")"
    grep -q "turn-secret is missing" <<<"$out" || { echo "$v: refused: $out"; bad=1; }
  done
  return "$bad"
}
ep_plant() { # the check's line(s), by a fixed string, out of a copy
  mkdir -p "$STAGE/plant" && cp deploy/turn/coturn-entrypoint.sh "$STAGE/plant/coturn-entrypoint.sh"
  local s
  for s in "$@"; do sed -i "/$s/d" "$STAGE/plant/coturn-entrypoint.sh"; done
  if cmp -s deploy/turn/coturn-entrypoint.sh "$STAGE/plant/coturn-entrypoint.sh"; then echo "plant: changed nothing"; return 1; fi
  EP="$STAGE/plant/coturn-entrypoint.sh"
}
ep_restore() { EP=deploy/turn/coturn-entrypoint.sh; }
p_ep_zero() { ep_plant 'echo "an end is'; }
p_ep_family() { ep_plant 'two families'; }
p_ep_order() { ep_plant 'above its last'; }
p_ep_ipzero() { ep_plant 'reads as any address'; }
# An IPv4-mapped end passes the checks above, but coturn compares the range
# as IPv6: on this IPv4 relay it matches no peer.
c_ep_mapped() { ep_refuses "never matches an IPv4 peer" LEM_TURN_DENIED_PEERS=::ffff:10.0.0.0-::ffff:10.255.255.255 \
  LEM_TURN_ALLOWED_PEERS=::ffff:0.0.0.1-::ffff:255.255.255.255 LEM_TURN_DENIED_PEERS=2001:db8::-::ffff:1.2.3.4; }
p_ep_mapped() { ep_plant 'an end is IPv4-mapped'; }
# The same for an IPv4-compatible end (::a.b.c.d).
c_ep_compat() { ep_refuses "never matches an IPv4 peer" LEM_TURN_DENIED_PEERS=::10.0.0.0-::10.255.255.255 \
  LEM_TURN_ALLOWED_PEERS=::1-::ffff:ffff LEM_TURN_DENIED_PEERS=2001:db8::-::1.2.3.4; }
p_ep_compat() { ep_plant 'an end is IPv4-compatible'; }
say "coturn's entrypoint: ranges coturn would read as unbounded"
if out="$(c_ep_accepts 2>&1)"; then row "entrypoint: valid ranges accepted" "a deployment's ranges pass the checks" "-" "pass"
else fail "entrypoint: $out"; row "entrypoint: valid ranges accepted" "a deployment's ranges pass the checks" "-" "FAIL"; fi
plant "entrypoint: no all-zero range end" "::-::1, 0.0.0.0-0.0.0.0, X-0.0.0.0, X-::: refused" "the all-zero checks removed" p_ep_zero ep_restore c_ep_zero
plant "entrypoint: one family per range" "10.0.0.0-::1, ::1-10.0.0.0: refused" "the family check removed" p_ep_family ep_restore c_ep_family
plant "entrypoint: first <= last" "10.0.0.9-10.0.0.1, 2001:db8::2-::1: refused" "the order checks removed" p_ep_order ep_restore c_ep_order
plant "entrypoint: no 0.0.0.0 own address" "LEM_TURN_{PUBLIC,PRIVATE}_IP=0.0.0.0: refused" "the 0.0.0.0 checks removed" p_ep_ipzero ep_restore c_ep_ipzero
plant "entrypoint: no IPv4-mapped end" "::ffff:10.0.0.0-::ffff:10.255.255.255 and the like: refused" "the mapped check removed" p_ep_mapped ep_restore c_ep_mapped
plant "entrypoint: no IPv4-compatible end" "::10.0.0.0-::10.255.255.255 and the like: refused" "the compatible check removed" p_ep_compat ep_restore c_ep_compat

# ---- coturn: whom the relay reaches, from the template alone ---------------------------------------
# The TURN stack above runs with LEM_TURN_ALLOWED_PEERS over the run's /24,
# and allowed-peer-ip beats denied-peer-ip, so it cannot show what the list
# does to a peer by itself. deploy/test/peers.yaml runs the pinned coturn
# from the template with only its CHANGE lines filled, an IPv4 and an IPv6
# relay address (production has IPv4 only), no allowed-peer-ip, and
# external-ip <public>/<its IPv4> as production's, on an internal network of
# its own; the probe's TestRelayPeerPolicy asks it for a permission to each
# class of peer (CreatePermission is decided on the address alone: a public
# peer is permitted with no route to it). Then each line whose class coturn
# does not refuse by itself is removed in turn, and that class's subtest
# must fail while public-ipv4 passes in the same run; the old ::/96 line must
# fail public-ipv4; no-tcp-relay removed must fail the TCP check.
PEERS_NET4="$(pick_subnet)" || exit 1
# A public-style IPv6 prefix, on an internal network: coturn's own IPv6
# address is then a public peer, the no-NAT case of TestRelayOwnHost.
PEERS_NET6="2a0f:6c65:${RUN:0:4}:${RUN:4:2}00"
PEERS_PUB=44.0.0.12
PEERS_TURN_SECRET="$(rnd 33)"
export PEERS_NET4 PEERS_NET6 PEERS_PUB PEERS_TURN_SECRET
# peers_seed DIR: DIR's template and the run's secret into coturn's volume.
peers_seed() {
  printf '%s' "$PEERS_TURN_SECRET" >"$1/turn-secret"
  seed "$PEERS" coturn-template "$1" 64534:64534 0700 0600
}
peers_restore() {
  rm -rf "$STAGE/peers" && cp -r deploy/coturn "$STAGE/peers"
  peers_seed "$STAGE/peers"
  "${PEERSC[@]}" restart coturn >/dev/null
  coturn_ready "$PEERS-coturn-1"
}
peers_plant() { # sed-expression on the template
  rm -rf "$STAGE/peers" && cp -r deploy/coturn "$STAGE/peers"
  sed -i "$1" "$STAGE/peers/turnserver.conf"
  if cmp -s deploy/coturn/turnserver.conf "$STAGE/peers/turnserver.conf"; then echo "plant: $1 changed nothing"; return 1; fi
  peers_seed "$STAGE/peers"
  "${PEERSC[@]}" restart coturn >/dev/null
  coturn_ready "$PEERS-coturn-1"
}
# peers_probe NAME: TestRelayPeerPolicy, its log in $OUT/probe-NAME.log.
peers_probe() {
  check_images "probe $1"
  "${PEERSC[@]}" --profile run run --rm --no-deps probe >"$OUT/probe-$1.log" 2>&1 || true
}
say "coturn's peer policy from the template alone (TestRelayPeerPolicy)"
rm -rf "$STAGE/peers" && cp -r deploy/coturn "$STAGE/peers"
peers_seed "$STAGE/peers"
"${PEERSC[@]}" up --detach --quiet-pull coturn >/dev/null
coturn_ready "$PEERS-coturn-1" || fail "the peers' coturn did not start"
peers_probe peers
grep -E -- '--- (PASS|FAIL|SKIP)' "$OUT/probe-peers.log" | sed 's/^/    /'
for c in public-ipv4 public-ipv6; do
  v="$(verdict peers "TestRelayPeerPolicy/$c")"
  row "relay peers: $c" "TestRelayPeerPolicy/$c: permitted" "-" "$v"
done
[ "$(verdict peers TestRelayPeerPolicy)" = pass ] || fail "TestRelayPeerPolicy (probe-peers.log)"
# The classes coturn 4.19.2 refuses by itself, whatever the list says
# (good_peer_addr: loopback, zero, link-local and the metadata service,
# unique-local, site-local, and multicast with no-multicast-peers): their
# lines removed together, each is still refused. No plant of the template
# can open them, so their rows are this, not a plant.
NATIVE=(this-network loopback link-local-metadata multicast-reserved ipv6-unspecified ipv6-loopback unique-local
  link-local-v6 site-local multicast-v6)
if peers_plant '/^denied-peer-ip=\(0\.0\.0\.0\|127\.\|169\.254\.\|224\.\|::1-\|fc00:\|fe80:\|fec0:\|ff00:\)/d'; then
  peers_probe peers-native
  for c in "${NATIVE[@]}"; do
    v="$(verdict peers "TestRelayPeerPolicy/$c")"
    w="$(verdict peers-native "TestRelayPeerPolicy/$c")"
    row "relay peers: $c" "TestRelayPeerPolicy/$c: refused" "its line removed: coturn's own check" "$v; with no line: $w"
    [ "$v" = pass ] && [ "$w" = pass ] || fail "TestRelayPeerPolicy/$c: $v, with no line $w (probe-peers*.log)"
  done
else
  fail "relay peers: planting the native classes failed"
fi
peers_restore
# peers_class CLASS SED DEFECT: with the class's line removed (SED), its
# subtest fails, and public-ipv4 passes in the same run (coturn answered).
# A subtest that did not run is no answer: it fails the run.
p_peers_line() { peers_plant "$PEERS_SED"; }
c_peers_class() {
  local n="peers-$PEERS_CLS" v p
  peers_probe "$n"
  v="$(verdict "$n" "TestRelayPeerPolicy/$PEERS_CLS")" p="$(verdict "$n" TestRelayPeerPolicy/public-ipv4)"
  [ "$v" = pass ] && [ "$p" = pass ] && return 0
  [ "$v" = FAIL ] && [ "$p" = pass ] && return 1
  fail "relay peers: $PEERS_CLS: no clear answer ($PEERS_CLS $v, public-ipv4 $p; probe-$n.log)"
  return 1
}
# Every class's plant seeds a fresh copy of the template with its one line
# removed, never building on the plant before, so they are held and restored
# at once (PLANT_HOLD): one peers_restore, and one restored run of
# TestRelayPeerPolicy, which runs every class's subtest each time, is each
# plant's restored check (its class and public-ipv4 pass).
c_peers_restored() { # CLASS
  local v p
  if [ -z "${MEMO[peers]:-}" ]; then peers_probe peers-restored; MEMO[peers]=1; fi
  v="$(verdict peers-restored "TestRelayPeerPolicy/$1")" p="$(verdict peers-restored TestRelayPeerPolicy/public-ipv4)"
  [ "$v" = pass ] && [ "$p" = pass ] || { echo "restored: $1 $v, public-ipv4 $p (probe-peers-restored.log)"; return 1; }
}
peers_class() {
  PEERS_CLS="$1" PEERS_SED="$2"
  PLANT_NO_BEFORE=1 PLANT_HOLD=1 PLANT_AFTER="c_peers_restored $1" \
    plant "relay peers: $1" "TestRelayPeerPolicy/$1: refused" "$3" p_peers_line peers_restore c_peers_class
}
peers_line() { peers_class "$1" "/^denied-peer-ip=$2/d" "denied-peer-ip $3 removed"; }
peers_line rfc1918-10 '10\.0\.0\.0-' '10.0.0.0/8'
peers_line cgnat '100\.64\.0\.0-' '100.64.0.0/10'
peers_line rfc1918-172 '172\.16\.0\.0-' '172.16.0.0/12'
peers_line ietf-192-0-0 '192\.0\.0\.0-' '192.0.0.0/24'
peers_line test-net-1 '192\.0\.2\.0-' '192.0.2.0/24'
peers_line 6to4-relay-anycast '192\.88\.99\.0-' '192.88.99.0/24'
peers_line rfc1918-192 '192\.168\.0\.0-' '192.168.0.0/16'
peers_line benchmarking '198\.18\.0\.0-' '198.18.0.0/15'
peers_line test-net-2 '198\.51\.100\.0-' '198.51.100.0/24'
peers_line test-net-3 '203\.0\.113\.0-' '203.0.113.0/24'
peers_line ipv4-compatible '::1-' '::1-::ffff:ffff'
peers_line ipv4-mapped '::ffff:0\.0\.0\.0-' '::ffff:0:0/96'
peers_line ipv4-translated '::ffff:0:0:0-' '::ffff:0:0:0/96'
peers_line nat64 '64:ff9b::-' '64:ff9b::/96'
peers_line nat64-local '64:ff9b:1::-' '64:ff9b:1::/48'
peers_line discard-only '100::-' '100::/64'
peers_line ietf-2001-23 '2001::-' '2001::/23'
peers_line documentation-v6 '2001:db8::-' '2001:db8::/32'
peers_line 6to4 '2002::-' '2002::/16'
peers_line documentation-3fff '3fff::-' '3fff::/20'
peers_line srv6-sids '5f00::-' '5f00::/16'
# No RFC 6062 TCP relaying: a TCP allocation asked for over TCP gets 442.
peers_class no-tcp-relay '/^no-tcp-relay$/d' "no-tcp-relay removed"
# The old ::/96 line: public-ipv4 must fail, with rfc1918-10 passing.
p_peers_any() { peers_plant 's|^denied-peer-ip=::1-::ffff:ffff$|denied-peer-ip=::-::ffff:ffff|'; }
c_peers_any() {
  local p r
  peers_probe peers-any
  p="$(verdict peers-any TestRelayPeerPolicy/public-ipv4)" r="$(verdict peers-any TestRelayPeerPolicy/rfc1918-10)"
  [ "$p" = pass ] && [ "$r" = pass ] && return 0
  [ "$p" = FAIL ] && [ "$r" = pass ] && return 1
  fail "relay peers: public-ipv4: no clear answer (public-ipv4 $p, rfc1918-10 $r; probe-peers-any.log)"
  return 1
}
PLANT_NO_BEFORE=1 PLANT_HOLD=1 PLANT_AFTER="c_peers_restored rfc1918-10" \
  plant "relay peers: public IPv4 permitted" "TestRelayPeerPolicy/public-ipv4: permitted" "denied-peer-ip=::-::ffff:ffff (the old line)" p_peers_any peers_restore c_peers_any
plants_restored peers_restore

# ---- the host firewall: the relay never reaches its own host -----------------------------------------
# coturn never refuses its own address (external-ip's private part is
# allowed implicitly, the public part mapped to it; without NAT the address
# is a public peer), so only the host firewall's output rules for coturn's
# uid keep a TURN credential off every UDP listener on the host
# (deploy/host/nftables.nft.template). The template is rendered as
# provision.sh renders it (no private-drop set) and loaded into coturn's
# network namespace (peers.yaml fw); TestRelayOwnHost runs there
# (probe-own), relays to its own listeners and coturn's STUN port on the
# private, public and IPv6 address (none may arrive), and relay to relay
# (which must). Not covered: the two TCP rules, behind no-tcp-relay (above).
rp="$(sed -n 's/^min-port=//p' deploy/coturn/turnserver.conf)-$(sed -n 's/^max-port=//p' deploy/coturn/turnserver.conf)"
if [ "$(grep -cF "sport $rp" deploy/host/nftables.nft.template)" = 4 ] &&
  [ "$(grep -cF "udp dport != $rp drop" deploy/host/nftables.nft.template)" = 2 ]; then
  row "host firewall: the relay range" "nftables.nft.template's = turnserver.conf's ($rp)" "-" "pass"
else
  fail "the host firewall's relay range is not turnserver.conf's $rp"
  row "host firewall: the relay range" "nftables.nft.template's = turnserver.conf's ($rp)" "-" "FAIL"
fi
fw_seed() { # TEMPLATE: rendered and seeded into fw
  mkdir -p "$STAGE/peers-fw"
  fw_render "$1" "$STAGE/peers-fw/nftables.nft"
  seed "$PEERS" fw "$STAGE/peers-fw" 0:0 0755 0644
}
# own_probe NAME: the firewall loaded, then TestRelayOwnHost.
own_probe() {
  check_images "probe $1"
  "${PEERSC[@]}" --profile run run --rm --no-deps fw >"$OUT/fw-$1.log" 2>&1 ||
    { fail "the host firewall's template did not load (fw-$1.log)"; return 0; }
  "${PEERSC[@]}" --profile run run --rm --no-deps probe-own >"$OUT/probe-$1.log" 2>&1 || true
}
OWN=(own-private-v4 own-public-v4 own-v6)
# Holds: every own-* passes and relay-to-relay delivers; planted: every
# own-* fails while relay-to-relay still delivers; else no answer.
c_own() {
  local c v all=pass none=FAIL r4 r6
  own_probe "$1"
  for c in "${OWN[@]}"; do
    v="$(verdict "$1" "TestRelayOwnHost/$c")"
    [ "$v" = pass ] || all=no
    [ "$v" = FAIL ] || none=no
  done
  r4="$(verdict "$1" TestRelayOwnHost/relay-to-relay-v4)" r6="$(verdict "$1" TestRelayOwnHost/relay-to-relay-v6)"
  [ "$r4" = pass ] && [ "$r6" = pass ] && [ "$all" = pass ] && return 0
  [ "$r4" = pass ] && [ "$r6" = pass ] && [ "$none" = FAIL ] && return 1
  fail "host firewall: no clear answer (probe-$1.log)"
  return 1
}
say "the host firewall: the relay never reaches its own host (TestRelayOwnHost)"
fw_seed deploy/host/nftables.nft.template
own_probe own
grep -E -- '--- (PASS|FAIL|SKIP)' "$OUT/probe-own.log" | sed 's/^/    /'
for c in "${OWN[@]}" relay-to-relay-v4 relay-to-relay-v6; do
  v="$(verdict own "TestRelayOwnHost/$c")"
  row "host firewall: $c" "TestRelayOwnHost/$c" "-" "$v"
  [ "$v" = pass ] || fail "TestRelayOwnHost/$c: $v (probe-own.log)"
done
p_own() {
  mkdir -p "$STAGE/plant" && grep -v 'fib daddr type local' deploy/host/nftables.nft.template >"$STAGE/plant/nftables.nft.template"
  fw_seed "$STAGE/plant/nftables.nft.template"
}
r_own() { fw_seed deploy/host/nftables.nft.template; }
c_own_check() { c_own own-check; }
PLANT_NO_BEFORE=1 plant "host firewall: relay off its own host" "TestRelayOwnHost/own-* (relay to relay delivers)" "the four relay-to-local output rules removed" p_own r_own c_own_check
timeout 60 "${PEERSC[@]}" logs --no-color --timestamps coturn >"$OUT/peers.log" 2>&1
lem_teardown_project "$PEERS" || fail "tearing down $PEERS"
}
lane b1 lane_b1
# The documented fallback, built from source, serves too.
c_fallback() {
  local rc=0
  setenv "$STAGE/cp.env" LEM_CONTROL_IMAGE "$SOURCE_IMAGE"
  { cp_x deploy/bin/lem-up && wait_healthz && [ "$(docker inspect --format '{{.Image}}' "$CP-control-1")" = "$SOURCE_IMAGE" ]; } || rc=1
  setenv "$STAGE/cp.env" LEM_CONTROL_IMAGE "$CONTROL_IMAGE"
  cp_x deploy/bin/lem-up && wait_healthz || rc=1
  return "$rc"
}
if c_fallback >>"$PLOG" 2>&1; then
  row "release image: the source fallback" "lem-build-image's source image serves /healthz" "-" "pass"
else
  fail "the source-built fallback image does not serve"
  row "release image: the source fallback" "lem-build-image's source image serves /healthz" "-" "FAIL"
fi
say "plants: TLS and response headers"
p_relayreport() { nginx_plant '/allow ${LEM_TURN_REPORT_FROM};/d; /^        deny all;$/d' templates/lem.conf.template; }
c_relayreport() { check_probe relayreport '^TestBundleHeaders$' 'TestBundleHeaders/relay-report-turn-only'; }
# Each nginx plant seeds a fresh copy of deploy/nginx with its one change,
# and its probe check is run planted and restored only: nginx_restore seeds
# deploy/nginx again, so the restored run is the run a check before the
# plant would make. The plants below are held and restored at once
# (PLANT_HOLD), each planted check seen on its own; their restored checks
# are two probe runs, TestBundleHeaders and TestBundleTLS, which every
# check below reads its own subtest from.
PLANT_NO_BEFORE=1 PLANT_HOLD=1
plant "HSTS (app and label hosts)" "TestBundleHeaders/hsts-*" "add_header Strict-Transport-Security removed" p_hsts nginx_restore c_hsts
plant "unknown names refused (TLS)" "TestBundleTLS/reject-unknown-name" "ssl_reject_handshake removed" p_reject nginx_restore c_reject
plant "TLS 1.2+ only" "TestBundleTLS/protocols" "ssl_protocols TLSv1 TLSv1.1 added, SECLEVEL 0" p_tls nginx_restore c_tls
# Key exchange. Without the line,
# OpenSSL 3.5's default list still puts the hybrid first, so (a) holds and
# only the P-384 preference goes: the log records (a)'s verdict there. The
# colon list is one tuple, where a client's key share decides: P-384 goes too.
p_hybrid() { nginx_plant 's|^ssl_ecdh_curve X25519MLKEM768/|ssl_ecdh_curve |' templates/lem.conf.template; }
p_groups() { nginx_plant '/^ssl_ecdh_curve /d' templates/lem.conf.template; }
p_tuples() { nginx_plant 's|^ssl_ecdh_curve X25519MLKEM768/secp384r1/X25519:prime256v1;|ssl_ecdh_curve X25519MLKEM768:secp384r1:X25519:prime256v1;|' templates/lem.conf.template; }
c_hybrid() { check_probe hybrid '^TestBundleTLS$' 'TestBundleTLS/hybrid'; }
c_p384() {
  local rc=0
  check_probe p384 '^TestBundleTLS$' 'TestBundleTLS/classical-p384' || rc=1
  echo "in the same run, TestBundleTLS/hybrid: $(verdict p384 TestBundleTLS/hybrid)"
  return "$rc"
}
plant "hybrid key exchange (X25519MLKEM768)" "TestBundleTLS/hybrid (app, label)" "X25519MLKEM768 dropped from ssl_ecdh_curve" p_hybrid nginx_restore c_hybrid
plant "P-384 over X25519 and P-256 (HRR)" "TestBundleTLS/classical-p384" "ssl_ecdh_curve removed (OpenSSL's default)" p_groups nginx_restore c_p384
plant "P-384 over X25519 and P-256 (HRR)" "TestBundleTLS/classical-p384" "ssl_ecdh_curve as one colon list, no tuples" p_tuples nginx_restore c_p384
plant "CP response headers unchanged" "TestBundleHeaders/cp-headers-unchanged" "add_header X-Frame-Options DENY" p_xfo nginx_restore c_xfo
plant "port 80: the app host only" "TestBundleHeaders/redirect-app-only" "default port-80 server redirects too" p_redirect nginx_restore c_redirect
plant "relay reports from TURN only" "TestBundleHeaders/relay-report-turn-only" "allow/deny on /v1/relay/report removed" p_relayreport nginx_restore c_relayreport
unset PLANT_NO_BEFORE PLANT_HOLD
plants_restored nginx_restore
# The certificate keys: P-384 on both instances (LEGO_KEY_TYPE EC384). The
# plant is lego's old EC256 in a compose override, and a forced renewal on
# each instance. The restore renews again without the override: first
# plainly, which must keep the P-256 certificate (a key type change alone
# re-issues nothing: the operator forces one renewal on the live hosts,
# docs/operations/deploy.md), then forced.
# serial_moved ADDRESS NAME SERIAL: the certificate served for NAME is no
# longer SERIAL (a renewal's reload has taken), waited for.
serial_moved() {
  local i now=""
  for i in $(seq 1 40); do
    now="$(serial "$1" "$2" 2>/dev/null || true)"
    [ -n "$now" ] && [ "$now" != "$3" ] && return 0
    sleep 0.25
  done
  echo "$2 on $1 still serves $3 ($now)"
  return 1
}
p_keytype() {
  local a t
  a="$(serial "$N.20" app.lem.test)" t="$(serial "$N.30" turn.lem.test)"
  printf 'services:\n  lego:\n    environment: { LEGO_KEY_TYPE: EC256 }\n' >"$STAGE/plant/lego-ec256.yaml"
  cp_x env LEM_COMPOSE_OVERRIDES="$REPO_ROOT/deploy/test/cp.yaml $STAGE/plant/lego-ec256.yaml" deploy/bin/lem-renew --renew-force &&
    turn_x env LEM_COMPOSE_OVERRIDES="$REPO_ROOT/deploy/test/turn.yaml $STAGE/plant/lego-ec256.yaml" deploy/bin/lem-renew --renew-force &&
    serial_moved "$N.20" app.lem.test "$a" && serial_moved "$N.30" turn.lem.test "$t"
}
KEYTYPE_ALONE="not run"
r_keytype() {
  local out a t
  out="$(cp_x deploy/bin/lem-renew 2>&1)" || { echo "$out"; return 1; }
  echo "$out"
  if grep -q 'unchanged; nothing reloaded' <<<"$out"; then KEYTYPE_ALONE=pass; else KEYTYPE_ALONE=FAIL; fi
  a="$(serial "$N.20" app.lem.test)" t="$(serial "$N.30" turn.lem.test)"
  cp_x deploy/bin/lem-renew --renew-force && turn_x deploy/bin/lem-renew --renew-force &&
    serial_moved "$N.20" app.lem.test "$a" && serial_moved "$N.30" turn.lem.test "$t"
}
c_keytype() { check_probe keytype '^TestBundleTLS$' 'TestBundleTLS/key-type'; }
c_keytype_turn() { check_probe keytypeturn '^TestBundleTLS$' 'TestBundleTLS/key-type-turn'; }
plant "certificate keys P-384 (nginx)" "TestBundleTLS/key-type (app, label)" "LEGO_KEY_TYPE EC256 (override), renewal forced" p_keytype r_keytype c_keytype
plant "certificate key P-384 (coturn)" "TestBundleTLS/key-type-turn (SIGUSR2 took it)" "LEGO_KEY_TYPE EC256 (override), renewal forced" p_keytype r_keytype c_keytype_turn
# The operator's check before restarting nginx on a new bundle
# (docs/operations/deploy.md): nginx -t in a one-off container with exactly
# lem-up's compose files and environment. It renders the templates (the
# planted line fails only once rendered) and refuses a group OpenSSL does
# not know, while the running nginx is untouched.
# The test's cp.yaml pins nginx's address on the world network, which the
# running nginx holds, so the one-off container here joins edge alone
# (production pins no address); every other setting is lem-up's.
NGINX_T='. deploy/bin/lem-common.sh && lem_load && lem_compose run --rm --no-deps -T nginx nginx -t -c /etc/lem-nginx/nginx.conf'
c_nginx_t() {
  mkdir -p "$STAGE/plant"
  printf 'services:\n  nginx:\n    networks: !override { edge: {} }\n' >"$STAGE/plant/nginx-t.yaml"
  cp_x env LEM_COMPOSE_OVERRIDES="$REPO_ROOT/deploy/test/cp.yaml $STAGE/plant/nginx-t.yaml" bash -c "$NGINX_T"
}
p_nginx_t() {
  rm -rf "$STAGE/plant/nginx" && cp -r deploy/nginx "$STAGE/plant/nginx"
  sed -i 's|^ssl_ecdh_curve .*|ssl_ecdh_curve X25519MLKEM768/nosuchgroup;|' "$STAGE/plant/nginx/templates/lem.conf.template"
  cmp -s "$T" "$STAGE/plant/nginx/templates/lem.conf.template" && return 1
  seed "$CP" nginx-conf "$STAGE/plant/nginx" 0:0 0755 0644
}
r_nginx_t() { seed "$CP" nginx-conf deploy/nginx 0:0 0755 0644; }
plant "pre-restart nginx -t (deploy.md)" "lem_compose run nginx nginx -t: ok" "ssl_ecdh_curve with an unknown group" p_nginx_t r_nginx_t c_nginx_t
if [ -z "${BUNDLE_SKIP_PLANTS:-}" ]; then
  [ "$KEYTYPE_ALONE" = pass ] || fail "a key type change alone re-issued the certificate (or lem-renew failed): docs/operations/deploy.md says it does not"
  row "a key type change alone" "lem-renew, EC256 cert, EC384 set: unchanged" "-" "$KEYTYPE_ALONE"
fi
# These are restored one at a time (rate and connection limits: each
# restored run on a freshly started nginx, as before), and run planted and
# restored only, as above.
PLANT_NO_BEFORE=1 plant "access log without query" "nginx log after ?code=LEMQUERYMARK" "log_format path \$request_uri" p_log nginx_restore c_log
PLANT_NO_BEFORE=1 plant "limit_req on static paths" "TestBundleRateLimit" "limit_req lines removed" p_limit nginx_restore c_limit
p_hdrto() { nginx_plant '/client_header_timeout 10s;/d' templates/lem.conf.template; }
c_hdrto() { check_probe hdrto '^TestBundleHeaderTimeout$' TestBundleHeaderTimeout; }
PLANT_NO_BEFORE=1 plant "slow headers cut at 10 s" "TestBundleHeaderTimeout" "client_header_timeout removed (60 s)" p_hdrto nginx_restore c_hdrto
# One person's browser: the dashboard and ten frames, twice, one address.
# The plant is the earlier setting: 64
# requests at once, HTTP/2 streams counted.
p_pageload() { nginx_plant 's|limit_conn lem_h2 512;|limit_conn lem_h2 64;|' templates/lem.conf.template; }
c_pageload() { check_probe pageload '^TestBundlePageLoad$' TestBundlePageLoad; }
PLANT_NO_BEFORE=1 plant "a page load is never refused" "TestBundlePageLoad (dashboard + 10 frames, x2)" "limit_conn lem_h2 64 (round 1's limit)" p_pageload nginx_restore c_pageload

# ---- coturn and the TURN host, beside the CP's sections ----------------------------------------------
# coturn's plants, its port floor and the host firewall's checks use the
# TURN stack, turn.env and the TURN host's state files, and probe from an
# address of their own (probe2): they run in the background while the
# terminator, hardening, admin, secrets, sign-up and plans sections work on
# the CP. The Route 53 plants restart fakeaws (the world's DNS), so they run
# after this lane ends.
lane_t1() {
PROBE_SVC=probe2
# ---- coturn: no relay inward ------------------------------------------------------------------------------
c_relay() { check_probe relay '^TestBundleRelayDeniesInward$' 'TestBundleRelayDeniesInward/inward'; }
# The public peer (1.1.1.1) alone: its planted run must fail on it, with
# the inward checks passing in the same run (coturn answered); anything
# else is no answer, and fails the run.
c_relay_public() {
  local p i
  check_probe relaypublic '^TestBundleRelayDeniesInward$' TestBundleRelayDeniesInward/public-peer || true
  p="$(verdict relaypublic TestBundleRelayDeniesInward/public-peer)" i="$(verdict relaypublic TestBundleRelayDeniesInward/inward)"
  [ "$i" = pass ] && [ "$p" = pass ] && return 0
  [ "$i" = pass ] && [ "$p" = FAIL ] && return 1
  fail "relay reaches public peers: no clear answer (public-peer $p, inward $i; probe-relaypublic.log)"
  return 1
}
p_relay() {
  rm -rf "$STAGE/plant/coturn" && cp -r deploy/coturn "$STAGE/plant/coturn"
  sed -i '/^denied-peer-ip=/d' "$STAGE/plant/coturn/turnserver.conf"
  seed "$TURN" coturn-template "$STAGE/plant/coturn" 0:0 0755 0644
  "${TURNC[@]}" restart coturn >/dev/null
  coturn_ready "$TURN-coturn-1"
}
r_relay() {
  seed "$TURN" coturn-template deploy/coturn 0:0 0755 0644
  "${TURNC[@]}" restart coturn >/dev/null
  coturn_ready "$TURN-coturn-1"
}
say "plants: coturn"
# Each template plant seeds a fresh copy of deploy/coturn with its one
# change, and r_relay seeds deploy/coturn again: they run planted and
# restored only, held and restored at once (as nginx's), their restored
# checks one run each of TestBundleRelayDeniesInward and TestBundleTLS.
PLANT_NO_BEFORE=1 PLANT_HOLD=1
plant "relay never inward (denied-peer-ip)" "TestBundleRelayDeniesInward" "the template's denied-peer-ip lines removed" p_relay r_relay c_relay
# turns: TLS 1.2+, with the hybrid.
# coturn refuses 1.0 and 1.1 by default; `tlsv1` alone does not open them
# (OpenSSL 3.5's security level 1 still refuses: measured), so the plant
# also lowers the level, as nginx's TLS plant does.
coturn_tls_plant() { # sed-expression on the template
  rm -rf "$STAGE/plant/coturn" && cp -r deploy/coturn "$STAGE/plant/coturn"
  sed -i "$1" "$STAGE/plant/coturn/turnserver.conf"
  if cmp -s deploy/coturn/turnserver.conf "$STAGE/plant/coturn/turnserver.conf"; then echo "plant: $1 changed nothing"; return 1; fi
  seed "$TURN" coturn-template "$STAGE/plant/coturn" 0:0 0755 0644
  "${TURNC[@]}" restart coturn >/dev/null
  coturn_ready "$TURN-coturn-1"
}
# The relay reaches public peers: the template's old ::/96 line, whose
# first address :: coturn reads as "no lower bound", refused every IPv4
# peer, and only allowed-peer-ip (here the run's /24) got past it.
p_relay_any() { coturn_tls_plant 's|^denied-peer-ip=::1-::ffff:ffff$|denied-peer-ip=::-::ffff:ffff|'; }
plant "relay reaches public peers" "TestBundleRelayDeniesInward/public-peer" "denied-peer-ip=::-::ffff:ffff (the old line)" p_relay_any r_relay c_relay_public
p_turn_tls10() { coturn_tls_plant 's|^\(pkey=.*\)$|\1\ntlsv1\ncipher-list=DEFAULT:@SECLEVEL=0|'; }
p_turn_hybrid() { coturn_tls_plant 's|^\(pkey=.*\)$|\1\nec-curve-name=secp384r1|'; }
# Only the relay's subtests: the CP's run beside them (lane t1) and may be
# restarting nginx.
c_turn_tls() { check_probe turntls '^TestBundleTLS$/^(protocols|hybrid)-turn$' 'TestBundleTLS/protocols-turn'; }
c_turn_hybrid() { check_probe turnhybrid '^TestBundleTLS$/^(protocols|hybrid)-turn$' 'TestBundleTLS/hybrid-turn'; }
plant "turns: TLS 1.2+ only" "TestBundleTLS/protocols-turn" "tlsv1, cipher-list DEFAULT:@SECLEVEL=0 added" p_turn_tls10 r_relay c_turn_tls
plant "turns: hybrid key exchange" "TestBundleTLS/hybrid-turn" "ec-curve-name=secp384r1 added" p_turn_hybrid r_relay c_turn_hybrid
unset PLANT_NO_BEFORE PLANT_HOLD
plants_restored r_relay
# turns: on 443 with the provisioned TURN host's port floor (turn.yaml:
# ip_unprivileged_port_start 443, as provision.sh sets on the host):
# coturn binds it under no-new-privileges with no capability in effect
# (first deployment, 2026-11-29): NoNewPrivs 1, CapEff 0,
# CapBnd exactly NET_BIND_SERVICE (so that turnserver can be executed).
c_turns443() {
  local i subj st
  for i in $(seq 1 80); do
    subj="$(tb sh -c "openssl s_client -connect $N.30:443 -servername turn.lem.test </dev/null 2>/dev/null | openssl x509 -noout -ext subjectAltName" 2>/dev/null)"
    grep -q "DNS:turn.lem.test" <<<"$subj" && break
    sleep 0.25
  done
  grep -q "DNS:turn.lem.test" <<<"$subj" || { echo "turns: on $N.30:443 presented no certificate for turn.lem.test"; docker logs --tail 5 "$TURN-coturn-1" 2>&1; return 1; }
  st="$(docker exec "$TURN-coturn-1" cat /proc/1/status)"
  grep -qE '^CapBnd:[[:space:]]+0000000000000400$' <<<"$st" || { echo "coturn's bounding set: $(grep CapBnd <<<"$st")"; return 1; }
  grep -qE '^CapEff:[[:space:]]+0000000000000000$' <<<"$st" || { echo "coturn's effective set: $(grep CapEff <<<"$st")"; return 1; }
  grep -qE '^NoNewPrivs:[[:space:]]+1$' <<<"$st" || { echo "coturn's no-new-privileges: $(grep NoNewPrivs <<<"$st")"; return 1; }
}
p_turns443() {
  # The TURN host without provision.sh's sysctl: Ubuntu's 1024.
  printf 'services:\n  coturn:\n    sysctls: { net.ipv4.ip_unprivileged_port_start: "1024" }\n' >"$STAGE/plant/coturn-floor.yaml"
  "${TURNC[@]}" --file "$STAGE/plant/coturn-floor.yaml" up --detach --no-deps coturn >/dev/null 2>&1
  sleep 3
}
r_turns443() { "${TURNC[@]}" up --detach --no-deps coturn >/dev/null 2>&1; coturn_ready "$TURN-coturn-1"; }
plant "turns: on 443, no capability" "TLS on :443; NoNewPrivs 1, CapEff 0, CapBnd NET_BIND_SERVICE" "the host's port floor 1024 (no provision sysctl)" p_turns443 r_turns443 c_turns443
# lem-up refuses to start coturn on a host whose floor is above 443.
FLOORUP=deploy/bin/lem-up
c_floor() {
  local out rc=0
  printf '1024\n' >"$STAGE/turn-port-floor"
  if out="$(turn_x "$FLOORUP" 2>&1)"; then echo "lem-up started the TURN stack on a port floor of 1024"; rc=1; fi
  grep -q "ip_unprivileged_port_start is 1024, above 443" <<<"$out" || { echo "lem-up did not say why: $(tail -n 2 <<<"$out")"; rc=1; }
  printf '443\n' >"$STAGE/turn-port-floor"
  return "$rc"
}
p_floor() { bin_plant lem-up 'lem_die "net.ipv4.ip_unprivileged_port_start is' && FLOORUP="$PLANT_BIN/lem-up"; }
r_floor() { FLOORUP=deploy/bin/lem-up; turn_x deploy/bin/lem-up >/dev/null 2>&1; }
plant "lem-up: the TURN host's port floor" "a floor of 1024: refused, said why" "lem-up without the floor check" p_floor r_floor c_floor
# The host firewall's check (lem_turn_firewall_state), as lem-selfcheck
# status reports it: the template's chain loaded into a throwaway namespace
# and listed by the host's own nft is what the loaded chain must be. So the
# same rules printed otherwise (another nft release) pass; a rule missing,
# an accept before the drops, or the chain without its output hook fail; no
# nft is said as such; with no namespace the template's text is compared,
# and said.
FWCHECK=deploy/bin/lem-selfcheck
fw_why() { # LISTING: the firewall reason lem-selfcheck status gives with it loaded
  cp "$STAGE/turn-nft-$1" "$STAGE/turn-nft-output"
  turn_x "$FWCHECK" status 2>&1 | grep -o "the host firewall's rules for coturn: .*" || true
}
c_fw_cmp() {
  local rc=0 w
  w="$(fw_why loaded)"
  [ -z "$w" ] || { echo "loaded, refused: $w"; rc=1; }
  cp "$STAGE/nft-print-alt.sed" "$STAGE/nft-print.sed"
  w="$(fw_why alt)"
  : >"$STAGE/nft-print.sed"
  [ -z "$w" ] || { echo "the same rules printed otherwise, refused: $w"; rc=1; }
  w="$(fw_why old)"
  grep -q "missing: .*fib daddr type local" <<<"$w" || { echo "a rule missing, not refused: $w"; rc=1; }
  w="$(fw_why accept)"
  grep -q "unexpected: meta skuid 64534 accept" <<<"$w" || { echo "an accept before the drops, not refused: $w"; rc=1; }
  w="$(fw_why nohook)"
  grep -q "missing: .*hook output" <<<"$w" || { echo "the chain without its hook, not refused: $w"; rc=1; }
  w="$(fw_why flushed)"
  grep -q "inet lem_host output is not loaded" <<<"$w" || { echo "flushed: $w"; rc=1; }
  w="$(LEM_NFT_TEST=/nonexistent/nft fw_why loaded)"
  grep -q "nft is not installed" <<<"$w" || { echo "no nft: $w"; rc=1; }
  # The template's rules loaded, the installed file older: a warning.
  fw_installed old
  w="$(fw_why loaded)"
  fw_installed
  grep -q "a reboot would load that one" <<<"$w" || { echo "the installed file older than the loaded rules: no warning: $w"; rc=1; }
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  # Captured first: grep -q quitting early would end status by SIGPIPE.
  w="$(turn_x "$FWCHECK" status 2>&1 || true)"
  grep -qx "host firewall: ok (compared in a throwaway network namespace)" <<<"$w" ||
    { echo "status does not say the namespace compared: $(grep '^host firewall' <<<"$w")"; rc=1; }
  : >"$STAGE/nft-scratch-off"
  w="$(fw_why loaded)"
  [ -z "$w" ] || { echo "no namespace, loaded, refused: $w"; rc=1; }
  w="$(fw_why old)"
  grep -q "the template's text was compared" <<<"$w" || { echo "no namespace, a rule missing: not said how it was compared: $w"; rc=1; }
  rm -f "$STAGE/nft-scratch-off"
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  return "$rc"
}
r_fw_cmp() { FWCHECK=deploy/bin/lem-selfcheck; rm -f "$STAGE/nft-scratch-off"; : >"$STAGE/nft-print.sed"; cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"; fw_installed; }
p_fw_ns() { bin_plant lem-common.sh 'out="$(lem_nft_scratch' && FWCHECK="$PLANT_BIN/lem-selfcheck"; }
# The comparison reduced to the drop rules (the earlier, weaker check).
p_fw_drops() {
  rm -rf "$PLANT_BIN" && cp -r deploy/bin "$PLANT_BIN"
  printf '%s\n' "lem_nft_norm() { sed -n 's/^[[:space:]]*\\(.* drop\\)\$/\\1/p'; }" >"$STAGE/plant/norm"
  sed -i -e "/^lem_nft_norm() {/r $STAGE/plant/norm" -e '/^lem_nft_norm() {/d' "$PLANT_BIN/lem-common.sh"
  grep -qF "(.* drop" "$PLANT_BIN/lem-common.sh" || { echo "plant: lem_nft_norm not replaced"; return 1; }
  FWCHECK="$PLANT_BIN/lem-selfcheck"
}
plant "host firewall check: as this nft prints it" "the same rules printed otherwise: pass" "the template's text compared (no namespace)" p_fw_ns r_fw_cmp c_fw_cmp
plant "host firewall check: the whole chain" "an accept before the drops, no hook: refused" "only the drop rules compared" p_fw_drops r_fw_cmp c_fw_cmp
# The real `unshare -n nft` path (no LEM_NFT_SCRATCH): lem-common.sh in a
# container with nft, unshare and the capabilities, its own namespace
# loaded with a ruleset, as on a host.
NSBIN=deploy/bin
ns_state() { # RULESET: lem_turn_firewall_state with RULESET loaded
  rm -rf "$STAGE/nsreal" && mkdir -p "$STAGE/nsreal/deploy/bin" "$STAGE/nsreal/deploy/host" "$STAGE/nsreal/etc"
  cp "$NSBIN/lem-common.sh" "$STAGE/nsreal/deploy/bin/"
  cp deploy/host/nftables.nft.template "$STAGE/nsreal/deploy/host/"
  cp "$STAGE/fw-host.nft" "$STAGE/nsreal/etc/nftables.nft"
  cp "$1" "$STAGE/nsreal/load.nft"
  tar -C "$STAGE/nsreal" --owner=0 --group=0 --numeric-owner -cf - . | docker run --rm -i --network none --label "$LEM_LABEL=bundle" --cap-drop ALL \
    --cap-add NET_ADMIN --cap-add SYS_ADMIN --entrypoint sh "lem-e2e/btools:$BUNDLE_TAG" -c \
    'mkdir /b && tar -x -C /b && nft -f /b/load.nft && LEM_BUNDLE=/b LEM_ETC=/b/etc bash -c ". /b/deploy/bin/lem-common.sh && lem_turn_firewall_state"'
}
c_fw_ns_real() {
  local rc=0 s
  s="$(ns_state "$STAGE/fw-host.nft")"
  [ "$s" = "$(printf 'ok\tnamespace\t')" ] || { echo "the template loaded, by the real namespace: $s"; rc=1; }
  s="$(ns_state "$STAGE/fw-host-old.nft")"
  [ "${s%%$'\t'*}" = stop ] && grep -q "namespace" <<<"$s" && grep -q "missing: .*fib daddr type local" <<<"$s" ||
    { echo "no own-host rules loaded, by the real namespace: $s"; rc=1; }
  return "$rc"
}
p_fw_ns_real() { bin_plant lem-common.sh 'unshare -n sh -c' && NSBIN="$PLANT_BIN"; }
r_fw_ns_real() { NSBIN=deploy/bin; }
plant "host firewall check: unshare -n" "the real namespace path: loaded ok, old stop" "unshare -n gone (the text comparison instead)" p_fw_ns_real r_fw_ns_real c_fw_ns_real
# provision.sh reloads the firewall whenever the loaded table is not what
# /etc/lem/nftables.nft loads, not only when it wrote the file (a run
# that failed after writing it, run again):
# lem_nft_installed_differs, with the real nft and unshare.
reload_says() { # LOADED INSTALLED: "differs" or "same"
  rm -rf "$STAGE/nsreal" && mkdir -p "$STAGE/nsreal/deploy/bin"
  cp "$NSBIN/lem-common.sh" "$STAGE/nsreal/deploy/bin/"
  cp "$2" "$STAGE/nsreal/inst.nft"
  if [ -n "$1" ]; then cp "$1" "$STAGE/nsreal/load.nft"; else : >"$STAGE/nsreal/load.nft"; fi
  tar -C "$STAGE/nsreal" --owner=0 --group=0 --numeric-owner -cf - . | docker run --rm -i --network none --label "$LEM_LABEL=bundle" --cap-drop ALL \
    --cap-add NET_ADMIN --cap-add SYS_ADMIN --entrypoint sh "lem-e2e/btools:$BUNDLE_TAG" -c \
    'mkdir /b && tar -x -C /b && { [ ! -s /b/load.nft ] || nft -f /b/load.nft; } &&
      bash -c ". /b/deploy/bin/lem-common.sh && if lem_nft_installed_differs /b/inst.nft; then echo differs; else echo same; fi"'
}
c_fw_reload() {
  local rc=0 r
  r="$(reload_says "$STAGE/fw-host.nft" "$STAGE/fw-host.nft")"
  [ "$r" = same ] || { echo "installed and loaded the same: $r"; rc=1; }
  r="$(reload_says "$STAGE/fw-host-old.nft" "$STAGE/fw-host.nft")"
  [ "$r" = differs ] || { echo "an older chain loaded than installed (a provision.sh that failed after writing it): $r"; rc=1; }
  r="$(reload_says "" "$STAGE/fw-host.nft")"
  [ "$r" = differs ] || { echo "nothing loaded: $r"; rc=1; }
  return "$rc"
}
p_fw_reload() { bin_sed lem-common.sh '/^lem_nft_installed_differs() {$/a\  return 1 # PLANT' && NSBIN="$PLANT_BIN"; }
plant "provision.sh: reload when not installed" "loaded older than installed, or none: differs" "reload only when the file was written" p_fw_reload r_fw_ns_real c_fw_reload

# lem-up starts no coturn while the host firewall's rules for it are not
# loaded (the table flushed, or a host provisioned before the own-host
# rules), and stops one already running (Docker's restart policy at boot).
FWUP=deploy/bin/lem-up
c_fw_up() {
  local out rc=0 l
  for l in flushed old; do
    cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
    "${TURNC[@]}" up --detach coturn >/dev/null 2>&1
    [ "$(docker inspect --format '{{.State.Running}}' "$TURN-coturn-1" 2>/dev/null)" = true ] || { echo "coturn did not start ($l)"; rc=1; }
    cp "$STAGE/turn-nft-$l" "$STAGE/turn-nft-output"
    if out="$(turn_x "$FWUP" 2>&1)"; then echo "lem-up started the TURN stack with the firewall $l"; rc=1; fi
    grep -q "the host firewall's rules for coturn" <<<"$out" || { echo "lem-up did not say why ($l): $(tail -n 2 <<<"$out")"; rc=1; }
    if [ "$(docker inspect --format '{{.State.Running}}' "$TURN-coturn-1" 2>/dev/null)" = true ]; then echo "coturn still runs with the firewall $l"; rc=1; fi
    [ -e "$STAGE/turn-state/firewall-stop" ] || { echo "lem-up did not set the firewall stop's mark ($l)"; rc=1; }
  done
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  turn_x deploy/bin/lem-up >/dev/null 2>&1 || { echo "lem-up refused with the firewall loaded"; rc=1; }
  [ ! -e "$STAGE/turn-state/firewall-stop" ] || { echo "lem-up left the firewall stop's mark"; rc=1; }
  return "$rc"
}
p_fw_up() { bin_plant lem-up 'lem_die "the host firewall' && FWUP="$PLANT_BIN/lem-up"; }
p_fw_up_stop() { bin_plant lem-up 'lem_stop_service coturn' && FWUP="$PLANT_BIN/lem-up"; }
r_fw_up() { FWUP=deploy/bin/lem-up; cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"; turn_x deploy/bin/lem-up >/dev/null 2>&1; }
plant "lem-up: the host firewall loaded" "flushed, or no own-host rules: refused, said why, coturn down" "lem-up without the firewall check" p_fw_up r_fw_up c_fw_up
plant "lem-up: a running coturn stopped" "flushed, or no own-host rules: the running coturn stopped" "lem-up refuses but leaves coturn running" p_fw_up_stop r_fw_up c_fw_up
p_fw_up_mark() { bin_plant lem-up ': >"$LEM_STATE_DIR' && FWUP="$PLANT_BIN/lem-up"; }
plant "lem-up: the firewall stop's mark" "flushed, or no own-host rules: the mark set" "lem-up stops coturn without the mark" p_fw_up_mark r_fw_up c_fw_up




}
lane t1 lane_t1

# The terminator's request side, with the echo backend in lem-control's place.
echo_on() {
  "${CPC[@]}" stop control >/dev/null
  docker run --detach --name "$CP-echo" --network "${CP}_edge" --network-alias control --read-only --cap-drop ALL \
    --security-opt no-new-privileges --user 10001:10001 --label "com.docker.compose.project=$CP" --label "$LEM_LABEL=bundle" \
    --entrypoint fakeaws "$(awk -v t="lem-e2e/bfakeaws:$BUNDLE_TAG" '$1 == t {print $2}' <<<"$IMAGES")" echo >/dev/null
  "${CPC[@]}" kill --signal HUP nginx >/dev/null
  echo_ready
}
# echo_ready: nginx's reload has taken the echo backend (it answers with what
# reached it, a JSON object naming the request's URI).
echo_ready() {
  local i out
  for i in $(seq 1 240); do
    out="$(tb curl -sS --max-time 2 --cacert /certs/ca.crt https://app.lem.test/v1/bundle-echo-ready 2>/dev/null || true)"
    grep -qF '"uri":"/v1/bundle-echo-ready"' <<<"$out" && return 0
    sleep 0.25
  done
  echo "bundle: the echo backend never answered through nginx" >&2
  return 1
}
echo_off() {
  docker rm -f "$CP-echo" >/dev/null
  "${CPC[@]}" start control >/dev/null
  "${CPC[@]}" kill --signal HUP nginx >/dev/null
  wait_healthz
}
ec() { check_probe "echo-$1" '^TestBundleTerminator$' "TestBundleTerminator/$1" BUNDLE_ECHO=1 LEM_E2E_ECHO=1; }
c_host() { ec host-verbatim; }
c_realip() { ec x-real-ip; }
c_cookie() { ec cookie-label-stripped && [ "$(verdict echo-cookie-label-stripped TestBundleTerminator/cookie-app-passed)" = pass ]; }
c_headers() {
  ec big-cookie-h1 && local s &&
    for s in big-cookie-h2 big-headers-h1 big-headers-h2; do [ "$(verdict echo-big-cookie-h1 "TestBundleTerminator/$s")" = pass ] || return 1; done
}
c_origin() { ec request-headers-unchanged; }
c_idle() { check_probe idle '^TestBundleTerminatorIdle$' 'TestBundleTerminatorIdle' BUNDLE_ECHO=1 LEM_E2E_ECHO=1; }
say "plants: the terminator's request side (echo backend)"
echo_on
# Held and restored at once, as the TLS and header plants: one restored
# run of TestBundleTerminator answers all five.
PLANT_NO_BEFORE=1 PLANT_HOLD=1
plant "Host passed whole" "TestBundleTerminator/host-verbatim" "proxy_set_header Host \$host" p_host nginx_restore c_host
plant "X-Real-IP overwritten" "TestBundleTerminator/x-real-ip" "proxy_set_header X-Real-IP removed" p_realip nginx_restore c_realip
plant "Cookie stripped on label hosts" "TestBundleTerminator/cookie-*" "proxy_set_header Cookie \"\" removed" p_cookie nginx_restore c_cookie
plant "1 MB headers, h1 and h2" "TestBundleTerminator/big-cookie,big-headers" "large_client_header_buffers 8 64k" p_headers nginx_restore c_headers
plant "no Origin added; Fetch Metadata kept" "TestBundleTerminator/request-headers-unchanged" "proxy_set_header Origin added" p_origin nginx_restore c_origin
unset PLANT_NO_BEFORE PLANT_HOLD
plants_restored nginx_restore
# 95 s idle per run, so it runs twice, not three times: planted (it fails as
# soon as nginx closes the socket, at 60 s) and restored (nginx_restore seeds
# deploy/nginx again, the configuration the run before the plant would see).
PLANT_NO_BEFORE=1 plant "WebSocket idle > 90 s" "TestBundleTerminatorIdle (95 s)" "proxy_read_timeout 60s" p_timeout nginx_restore c_idle
p_connlimit() { nginx_plant '/limit_conn lem_h1 64;/d' templates/lem.conf.template; }
c_connlimit() { check_probe connlimit '^TestBundleConnLimit$' TestBundleConnLimit BUNDLE_ECHO=1 LEM_E2E_ECHO=1; }
PLANT_NO_BEFORE=1 plant "64 HTTP/1.1 connections per address" "TestBundleConnLimit (80 WebSockets)" "limit_conn lem_h1 removed" p_connlimit nginx_restore c_connlimit
p_connh2() { nginx_plant '/limit_conn lem_h2 512;/d' templates/lem.conf.template; }
c_connh2() { check_probe connh2 '^TestBundleConnLimitH2$' TestBundleConnLimitH2 BUNDLE_ECHO=1 LEM_E2E_ECHO=1; }
PLANT_NO_BEFORE=1 plant "512 HTTP/2 requests per address" "TestBundleConnLimitH2 (640 held)" "limit_conn lem_h2 removed" p_connh2 nginx_restore c_connh2
echo_off

# ---- container hardening plants: an override file, the one service recreated -------------------------
hard_plant() { # service yaml-body
  printf 'services:\n  %s:\n%s\n' "$1" "$2" >"$STAGE/plant/hardening.yaml"
  "${CPC[@]}" --file "$STAGE/plant/hardening.yaml" up --detach --no-deps "$1" >/dev/null 2>&1
}
hard_restore() { "${CPC[@]}" up --detach --no-deps nginx control >/dev/null 2>&1; wait_healthz; }
c_hard() { [ -z "$(hardening "$CP")" ]; }
p_ro() { hard_plant nginx '    read_only: false'; }
p_capdrop() { hard_plant nginx '    cap_drop: !reset []'; }
p_capadd() { hard_plant control '    cap_add: [NET_RAW]'; }
p_nnp() { hard_plant nginx '    security_opt: !reset []'; }
p_root() { hard_plant nginx '    user: "0:0"'; }
p_mem() { hard_plant nginx '    mem_limit: !reset null'; }
p_logs() { hard_plant nginx '    logging: !override { driver: json-file }'; }
p_restart() { hard_plant nginx '    restart: "no"'; }
p_cpnet() {
  # Relative paths resolve against --project-directory, so the copy may live
  # in the stage directory.
  sed 's|    networks: \[edge, outbound\]|    networks: [edge, outbound, public]|' deploy/control/compose.yaml >"$STAGE/plant/compose.yaml"
  cmp -s deploy/control/compose.yaml "$STAGE/plant/compose.yaml" && return 1
  STATIC_CP="$STAGE/plant/compose.yaml"
}
r_cpnet() { STATIC_CP=deploy/control/compose.yaml; }
c_static() { [ -z "$(static_checks)" ]; }
say "plants: container hardening"
plant "read-only root" "inspect: ReadonlyRootfs" "nginx read_only: false" p_ro hard_restore c_hard
plant "every capability dropped" "inspect: CapDrop ALL" "nginx cap_drop reset" p_capdrop hard_restore c_hard
plant "no capability added" "inspect: CapAdd" "control cap_add NET_RAW" p_capadd hard_restore c_hard
plant "no-new-privileges" "inspect: SecurityOpt" "nginx security_opt reset" p_nnp hard_restore c_hard
plant "non-root user" "inspect: User" "nginx user 0:0" p_root hard_restore c_hard
plant "memory limit" "inspect: Memory" "nginx mem_limit reset" p_mem hard_restore c_hard
plant "log rotation" "inspect: LogConfig max-size" "nginx logging without max-size" p_logs hard_restore c_hard
plant "restart policy" "inspect: RestartPolicy" "nginx restart: no" p_restart hard_restore c_hard
plant "lem-control off the public network" "the production file: control's networks" "control joins nginx's public network" p_cpnet r_cpnet c_static
# The admin dashboard is a socket, never a port.
p_ctlport() {
  printf 'services:\n  control:\n    ports: ["8090:8082"]\n' >"$STAGE/plant/control-port.yaml"
  STATIC_CP_OVERRIDE="$STAGE/plant/control-port.yaml"
}
r_ctlport() { STATIC_CP_OVERRIDE=; }
p_adminmount() {
  sed '/source: \/var\/lib\/lem\/admin, target: \/run\/lem-admin/d' deploy/control/compose.yaml >"$STAGE/plant/compose.yaml"
  cmp -s deploy/control/compose.yaml "$STAGE/plant/compose.yaml" && return 1
  STATIC_CP="$STAGE/plant/compose.yaml"
}
# The layout that a reboot broke: the directory in /run, which only lem-up
# makes, and Docker's restart after a boot runs without lem-up.
p_adminrun() {
  sed 's|source: /var/lib/lem/admin, target: /run/lem-admin|source: /run/lem-admin, target: /run/lem-admin|' \
    deploy/control/compose.yaml >"$STAGE/plant/compose.yaml"
  cmp -s deploy/control/compose.yaml "$STAGE/plant/compose.yaml" && return 1
  STATIC_CP="$STAGE/plant/compose.yaml"
}
plant "lem-control publishes no port" "the production file: published ports" "an override publishing 8090:8082 for control" p_ctlport r_ctlport c_static
plant "the admin socket's directory" "the production file: /var/lib/lem/admin bind mount" "the mount removed" p_adminmount r_cpnet c_static
plant "nothing mounted from /run" "the production file: no bind source under /run" "the admin directory back in /run/lem-admin" p_adminrun r_cpnet c_static

# ---- the admin dashboard: a socket in a group's directory, never a port ----------------
# lem-up made LEM_ADMIN_DIR (the stage's stand-in for /var/lib/lem/admin)
# 2750; the admin-sock volume's `admin` directory, which lem-control sees
# there, the test seeded as a host's would be. The probe container mounts the volume as the operator's
# SSH forward reaches the socket: in the group (ADMIN_GID), or outside it.
say "the admin dashboard"
# admin_token: the access token lem-control wrote at its last start, read
# as `cat` over SSH reads it on the host (never written to a log here).
admin_token() { in_vol "$CP" admin-sock 'cat /d/admin/admin.token' 2>/dev/null; }
admin_curl() { # USER:GROUP TOKEN curl-arguments... (TOKEN "": no Lem-Admin header)
  local u="$1" t="$2"
  shift 2
  [ -z "$t" ] || set -- -H "Lem-Admin: $t" "$@"
  docker run --rm --network none --label "$LEM_LABEL=bundle" --user "$u" --read-only --cap-drop ALL \
    --security-opt no-new-privileges \
    --mount "type=volume,src=$(vol "$CP" admin-sock),dst=/run/lem-admin,volume-subpath=admin" \
    --entrypoint curl "$(image_of tools)" --unix-socket /run/lem-admin/admin.sock "$@"
}
c_admin_listen() {
  local ports
  # 127.0.0.11 (0B00007F) is Docker's embedded DNS resolver, which listens
  # in every user-defined network's namespace; not lem-control's.
  ports="$("${CPC[@]}" exec -T control cat /proc/net/tcp /proc/net/tcp6 |
    awk '$4 == "0A" && $2 !~ /^0B00007F:/ { n = split($2, a, ":"); print a[n] }' | sort -u | tr '\n' ' ')"
  [ "$ports" = "1F92 " ] || { echo "control's listening TCP ports (hex): $ports"; return 1; }
}
if c_admin_listen >>"$PLOG" 2>&1; then row "admin: no TCP listener" "control's LISTEN sockets: 8082 only" "-" "pass"
else fail "lem-control listens on a TCP port other than 8082"; row "admin: no TCP listener" "control's LISTEN sockets: 8082 only" "-" "FAIL"; fi
c_admin_modes() {
  local got
  [ "$(stat -c %a "$STAGE/cp-admin")" = 2750 ] || { echo "lem-up made $STAGE/cp-admin $(stat -c %a "$STAGE/cp-admin")"; return 1; }
  got="$(in_vol "$CP" admin-sock 'stat -c "%a %u %g %F" /d/admin /d/admin/admin.sock /d/admin/admin.token')"
  [ "$got" = "2750 10001 $ADMIN_GID directory
660 10001 $ADMIN_GID socket
640 10001 $ADMIN_GID regular file" ] || { echo "admin directory, socket and token: $got"; return 1; }
}
p_admindir() { in_vol "$CP" admin-sock 'chmod 0777 /d/admin'; }
r_admindir() { in_vol "$CP" admin-sock 'chmod 2750 /d/admin'; }
plant "admin: the socket's modes" "dir 2750 10001:gid, socket 0660, token 0640, lem-up's 2750" "the directory chmod 0777" p_admindir r_admindir c_admin_modes
# Outside the group, no connection: the plant opens the directory and the
# socket to everyone, so the check is seen to connect when it can.
c_admin_outsider() {
  local st=0
  admin_curl 4242:4242 "$(admin_token)" -sS -o /dev/null -H 'Host: 127.0.0.1:8445' http://x/admin/api/v1/system || st=$?
  # curl's 7: it could not connect (the directory's search permission).
  [ "$st" = 7 ] || { echo "outside the group: curl exited $st, not 7 (no connection)"; return 1; }
}
p_adminopen() { in_vol "$CP" admin-sock 'chmod 0755 /d/admin && chmod 0666 /d/admin/admin.sock'; }
r_adminopen() { in_vol "$CP" admin-sock 'chmod 2750 /d/admin && chmod 0660 /d/admin/admin.sock'; }
plant "admin: only the group connects" "uid 4242 outside the gid: no connection" "directory 0755, socket 0666" p_adminopen r_adminopen c_admin_outsider
c_admin_api() {
  local out tok
  tok="$(admin_token)"
  [[ "$tok" =~ ^[A-Za-z0-9_-]{43}$ ]] || { echo "the token file holds no 43-character base64url token"; return 1; }
  out="$(admin_curl "4242:$ADMIN_GID" "$tok" -sS -w '\n%{http_code} %{content_type}' -H 'Host: 127.0.0.1:8445' \
    http://x/admin/api/v1/system)" || { echo "in the group: $(tail -n 1 <<<"$out")"; return 1; }
  [[ "$(tail -n 1 <<<"$out")" =~ ^200\ application/json ]] || { echo "system: $(tail -n 1 <<<"$out")"; return 1; }
  sed '$d' <<<"$out" | docker run --rm -i --network none "$(image_of tools)" jq -e 'type == "object"' >/dev/null ||
    { echo "system: not a JSON object"; return 1; }
  out="$(admin_curl "4242:$ADMIN_GID" "$tok" -sS -o /dev/null -w '%{http_code}' -H 'Host: evil.test:8445' \
    http://x/admin/api/v1/system)" || { echo "Host evil.test: $out"; return 1; }
  [ "$out" = 421 ] || { echo "Host evil.test:8445 answered $out, not 421"; return 1; }
}
if c_admin_api >>"$PLOG" 2>&1; then row "admin: the API over the socket" "in the group, with the token: system 200 JSON; Host evil 421" "-" "pass"
else fail "the admin API over the socket"; row "admin: the API over the socket" "in the group, with the token: system 200 JSON; Host evil 421" "-" "FAIL"; fi
# The access token: without it, with the earlier fixed `1`, or with
# another, the API refuses; the group alone is not enough.
c_admin_token() {
  local t code
  for t in "" 1 "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; do
    code="$(admin_curl "4242:$ADMIN_GID" "$t" -sS -o /dev/null -w '%{http_code}' -H 'Host: 127.0.0.1:8445' \
      http://x/admin/api/v1/system)" || { echo "token '${t:0:3}': curl failed"; return 1; }
    [ "$code" = 401 ] || { echo "token '${t:0:3}': $code, not 401"; return 1; }
  done
}
if c_admin_token >>"$PLOG" 2>&1; then row "admin: the access token" "no token, 'Lem-Admin: 1', another token: 401" "-" "pass"
else fail "the admin API without its token"; row "admin: the access token" "no token, 'Lem-Admin: 1', another token: 401" "-" "FAIL"; fi
# A reboot: the host's /run is emptied, and Docker restarts the containers
# by their restart policy, without lem-up. Nothing lem-control mounts is in
# /run, so it comes back healthy, the dashboard on its socket with a new
# token and the old one refused. The plant is the earlier layout's reboot:
# the admin directory gone (it was in /run), which keeps lem-control, and
# with it the public service, down.
reboot_cp() {
  docker stop "$CP-nginx-1" "$CP-control-1" >/dev/null || return 1
  # What a reboot clears of the host's /run: nothing of control's mounts.
  docker start "$CP-control-1" >/dev/null && docker start "$CP-nginx-1" >/dev/null
}
c_reboot() {
  local old new code
  old="$(admin_token)"
  reboot_cp || { echo "Docker could not start lem-control"; return 1; }
  wait_healthz || return 1
  new="$(admin_token)"
  [ -n "$new" ] && [ "$new" != "$old" ] || { echo "no new token after the restart"; return 1; }
  code="$(admin_curl "4242:$ADMIN_GID" "$new" -sS -o /dev/null -w '%{http_code}' -H 'Host: 127.0.0.1:8445' \
    http://x/admin/api/v1/system)" || { echo "the new token: curl failed"; return 1; }
  [ "$code" = 200 ] || { echo "the new token: $code, not 200"; return 1; }
  [ -z "$old" ] && return 0
  code="$(admin_curl "4242:$ADMIN_GID" "$old" -sS -o /dev/null -w '%{http_code}' -H 'Host: 127.0.0.1:8445' \
    http://x/admin/api/v1/system)" || { echo "the old token: curl failed"; return 1; }
  [ "$code" = 401 ] || { echo "the old token: $code, not 401"; return 1; }
}
p_reboot() { in_vol "$CP" admin-sock 'rm -rf /d/admin'; }
r_reboot() { admin_mkdir && docker start "$CP-control-1" >/dev/null && docker start "$CP-nginx-1" >/dev/null && wait_healthz; }
plant "a reboot: Docker restarts lem-control" "docker start, no lem-up: healthy, a new token, the old refused" "the admin directory gone (the /run layout after a boot)" p_reboot r_reboot c_reboot
# The dashboard cannot start: lem-control logs it and serves the public
# service without it. The admin directory unwritable, its socket and token
# removed, lem-control restarted: /healthz answers, and nothing listens on
# the admin socket.
c_admin_degraded() {
  local st=0 rc=0
  in_vol "$CP" admin-sock 'rm -f /d/admin/admin.sock /d/admin/admin.token && chmod 0550 /d/admin' || return 1
  docker restart "$CP-control-1" >/dev/null || rc=1
  if [ "$rc" = 0 ] && wait_healthz; then
    admin_curl "4242:$ADMIN_GID" "" -sS -o /dev/null http://x/admin/api/v1/system || st=$?
    # curl's 7: no socket to connect to.
    [ "$st" = 7 ] || { echo "the admin socket answered (curl $st) while its directory was unwritable"; rc=1; }
  else
    echo "lem-control did not serve /healthz with its admin directory unwritable"
    rc=1
  fi
  { in_vol "$CP" admin-sock 'chmod 2750 /d/admin' && docker restart "$CP-control-1" >/dev/null && wait_healthz; } || rc=1
  return "$rc"
}
if c_admin_degraded >>"$PLOG" 2>&1; then row "admin off, public up" "admin directory unwritable: /healthz 200, no socket" "-" "pass"
else fail "lem-control with an unusable admin directory"; row "admin off, public up" "admin directory unwritable: /healthz 200, no socket" "-" "FAIL"; fi
# The public name: nginx answers /admin itself, so no
# lem-control answer (application/problem+json, or the dashboard) is seen.
c_admin_public() {
  local path got
  for path in /admin /admin/ /admin/api/v1/system; do
    got="$(tb curl -sS -o /dev/null -w '%{http_code} %{content_type}' --cacert /certs/ca.crt "https://app.lem.test$path")"
    [[ "$got" =~ ^404\ text/html ]] || { echo "https://app.lem.test$path: $got"; return 1; }
  done
}
p_adminloc() { nginx_plant '/^    location = \/admin {$/,+5d' templates/lem.conf.template; }
plant "admin: not on the public name" "/admin, /admin/, /admin/api/v1/system: nginx 404" "the template without the /admin locations" p_adminloc nginx_restore c_admin_public

# ---- secrets plants ---------------------------------------------------------------------------------
c_secrets() { [ -z "$(scan_secrets "${IMAGES_DEPLOYED[@]}" "${PLANTED_IMAGE:-}")" ]; }
p_secret_env() { hard_plant nginx "    environment: { LEM_PLANTED: \"$TURN_SECRET\" }"; }
p_secret_img() {
  docker rm -f "$P-plant" >/dev/null 2>&1
  docker run --name "$P-plant" --network none --entrypoint sh --label "$LEM_LABEL=bundle" "$NGINX_IMAGE" -c "printf %s '$TURN_SECRET' >/etc/planted" >/dev/null
  PLANTED_IMAGE="$(docker commit --change "LABEL org.lem.bundle-plant=$P" "$P-plant")"
  docker rm -f "$P-plant" >/dev/null
}
r_secret_img() { docker image rm -f "$PLANTED_IMAGE" >/dev/null; PLANTED_IMAGE=""; }
c_modes() { [ -z "$(secret_modes 2>&1 || echo failed)" ]; }
p_mode() { in_vol "$CP" control-secrets 'chmod 0644 /d/turn-secret'; }
r_mode() { in_vol "$CP" control-secrets 'chmod 0600 /d/turn-secret'; }
say "plants: secrets"
plant "no secret in a container's settings" "scan: docker inspect" "the TURN secret in nginx's environment" p_secret_env hard_restore c_secrets
plant "no secret in an image layer" "scan: docker image save" "an image with the TURN secret in a layer" p_secret_img r_secret_img c_secrets
plant "secret files 0600" "stat in each container" "control's turn-secret chmod 0644" p_mode r_mode c_modes

# ---- sign-up mode --------------------------------------------------------------------------------------
c_signup() { check_probe signup '^TestBundleSignUp$' 'TestBundleSignUp'; }
render_cp() { cp_x deploy/bin/lem-render control-json >"$STAGE/cp-etc/control/control.json" && seed_cp_config && "${CPC[@]}" restart control >/dev/null && wait_healthz; }
p_signup() { setenv "$STAGE/cp.env" LEM_SIGNUP open; render_cp; }
r_signup() { setenv "$STAGE/cp.env" LEM_SIGNUP allowlist; render_cp; }
say "plants: the sign-up gate"
# Planted and restored only: r_signup renders and loads the same control.json
# a run before the plant would see.
PLANT_NO_BEFORE=1 plant "signup allowlist" "TestBundleSignUp" "control.json signup \"open\"" p_signup r_signup c_signup

# ---- the plans block: LEM_PLANS ------------------------------------------
# No silent default: unset writes no block (lem-admin entitle says so);
# free writes the hosted figures; unlimited a block that limits nothing;
# any other value is refused by lem-render and lem-up, naming the two.
# Each accepted value is rendered, lem-control restarted on it (it refuses
# a block it cannot take), and read back through lem-admin entitle.
CONTROL_JSON="$STAGE/cp-etc/control/control.json"
# plans_case VALUE BLOCK NOT MATCH...: LEM_PLANS=VALUE rendered (BLOCK: yes
# or no "plans" in control.json) and lem-control restarted on it; lem-admin
# entitle on a user shows every MATCH and not NOT (EREs).
plans_case() {
  local v="$1" block="$2" not="$3" uid out m
  shift 3
  setenv "$STAGE/cp.env" LEM_PLANS "$v"
  render_cp || { echo "lem-control did not come up"; return 1; }
  if grep -q '"plans"' "$CONTROL_JSON"; then [ "$block" = yes ] || { echo "a plans block written"; return 1; }
  else [ "$block" = no ] || { echo "no plans block written"; return 1; }; fi
  uid="$(cp_x deploy/bin/lem-admin list 2>/dev/null | grep -oE '\bu_[0-9A-Za-z]+' | head -n 1 || true)"
  [ -n "$uid" ] || { echo "no user to look at"; return 1; }
  out="$(cp_x deploy/bin/lem-admin entitle "$uid" 2>&1)" || { echo "entitle: $out"; return 1; }
  for m in "$@"; do grep -qE -- "$m" <<<"$out" || { echo "entitle has no /$m/: $(head -n 1 <<<"$out")"; return 1; }; done
  ! grep -qE -- "$not" <<<"$out" || { echo "entitle has /$not/"; return 1; }
}
# plans_refused VALUE: lem-render and lem-up each refuse it (lem_load,
# before either does anything), naming free and unlimited.
plans_refused() {
  local out
  setenv "$STAGE/cp.env" LEM_PLANS "$1"
  if out="$(cp_x deploy/bin/lem-render control-json 2>&1 >/dev/null)"; then echo "lem-render accepted it"; return 1; fi
  grep -q 'LEM_PLANS must be free .* or unlimited ' <<<"$out" || { echo "lem-render: not by name: $out"; return 1; }
  if out="$(cp_x deploy/bin/lem-up 2>&1)"; then echo "lem-up accepted it"; return 1; fi
  grep -q 'LEM_PLANS must be free .* or unlimited ' <<<"$out" || { echo "lem-up: not by name: $(tail -n 1 <<<"$out")"; return 1; }
}
plans_row() { # NAME CHECK FN ARGS...
  local name="$1" check="$2" r
  shift 2
  if r="$("$@")"; then row "$name" "$check" "-" "pass"; else fail "$name: $r"; row "$name" "$check" "-" "FAIL"; fi
}
say "the plans block: LEM_PLANS"
NOPLANS='configures no plans'
plans_row "LEM_PLANS unset: no plans block" "control.json, lem-control up, entitle" \
  plans_case "" no '^shares +25 ' "$NOPLANS" '^shares +unlimited +plan'
plans_row "LEM_PLANS=free: the hosted figures" "control.json, lem-control up, entitle" \
  plans_case free yes "$NOPLANS" '^shares +25 +plan' '^visitor_relay +5GB +plan' '^publication_days +30d +plan'
plans_row "LEM_PLANS=unlimited: a block, no limit" "control.json, lem-control up, entitle" \
  plans_case unlimited yes "$NOPLANS" '^shares +unlimited +plan' '^visitor_relay +unlimited +plan' '^publication_days +90d +plan'
plans_row "LEM_PLANS=none: refused" "lem-render and lem-up, naming the two" plans_refused none
# The abuse mailbox every refused report names: rendered, and lem-control
# (up on it through every case above) took it.
abuse_rendered() { grep -q '"abuse_contact": "abuse@lem.test",' "$CONTROL_JSON" || { echo "not in control.json"; return 1; }; }
plans_row "LEM_ABUSE_CONTACT rendered" "control.json's abuse_contact, lem-control up" abuse_rendered
setenv "$STAGE/cp.env" LEM_PLANS ""
render_cp || fail "lem-control back on no plans block"

lane_join t1

# ---- the self-check on the CP: /healthz while a warning holds, the relay's STUN ----------------------
SELFCHECK=deploy/bin/lem-selfcheck
warn_cp() { setenv "$STAGE/cp.env" LEM_DISK_WARN_PCT 0; cp_x "$SELFCHECK"; }
clear_cp() { setenv "$STAGE/cp.env" LEM_DISK_WARN_PCT 100; cp_x deploy/bin/lem-selfcheck; }
c_healthz_warn() {
  # From a known state: no flag (the real self-check), then the warning.
  clear_cp >/dev/null 2>&1
  warn_cp >/dev/null 2>&1
  check_probe healthz503 '^TestBundleHealthz$' TestBundleHealthz BUNDLE_HEALTHZ=503 LEM_E2E_HEALTHZ=503
}
r_healthz() { SELFCHECK=deploy/bin/lem-selfcheck; clear_cp; nginx_restore; }
p_sc_nginx() { bin_plant lem-selfcheck 'warning.new' && SELFCHECK="$PLANT_BIN/lem-selfcheck"; }
say "the self-check: /healthz while a warning holds"
# Planted and restored only: r_healthz puts back the self-check, the flag
# cleared and deploy/nginx, the state a run before the plant would see.
PLANT_NO_BEFORE=1 plant "/healthz 503 on a warning (nginx)" "TestBundleHealthz (expects 503)" "nginx's /run/lem/warning test removed" p_healthz r_healthz c_healthz_warn
PLANT_NO_BEFORE=1 plant "/healthz 503 on a warning (self-check)" "TestBundleHealthz (expects 503)" "lem-selfcheck never writes the flag" p_sc_nginx r_healthz c_healthz_warn
clear_cp >/dev/null 2>&1
probe healthz-clear BUNDLE_HEALTHZ=200 LEM_E2E_HEALTHZ=200 -- -test.run '^TestBundleHealthz$' || fail "healthz back to 200 after the warning"

# The relay's STUN, from the CP (the staging deployment whose LEM_TURN_HOST
# did not resolve looked healthy everywhere): coturn answering, no warning;
# a name that does not resolve, or an address where nothing answers STUN, a
# notice naming it and what breaks. A notice, never a warning: the byte
# stop stops coturn on purpose for the rest of the month, and a warning
# would hold /healthz (the CP's only liveness alarm) at 503 all that time.
c_stun_notice() {
  local out rc=0
  out="$(cp_x "$SELFCHECK" status 2>&1)"
  if grep -q "STUN at" <<<"$out"; then echo "a STUN notice while coturn answers: $out"; return 1; fi
  setenv "$STAGE/cp.env" LEM_TURN_HOST nostun.lem.test
  out="$(cp_x "$SELFCHECK" status 2>&1)"
  grep -q "^notice: STUN at nostun.lem.test:3478: the name does not resolve: no terminal or app can connect from outside the machine's own network" <<<"$out" ||
    { echo "no notice for a name that does not resolve: $out"; rc=1; }
  setenv "$STAGE/cp.env" LEM_TURN_HOST app.lem.test
  out="$(cp_x "$SELFCHECK" status 2>&1)"
  grep -q "^notice: STUN at app.lem.test:3478: no answer from $N.20: no terminal" <<<"$out" ||
    { echo "no notice for an address that does not answer STUN: $out"; rc=1; }
  setenv "$STAGE/cp.env" LEM_TURN_HOST turn.lem.test
  return "$rc"
}
p_stun_notice() { bin_plant lem-selfcheck 'lem_stun_problem' && SELFCHECK="$PLANT_BIN/lem-selfcheck"; }
r_stun() { SELFCHECK=deploy/bin/lem-selfcheck; setenv "$STAGE/cp.env" LEM_TURN_HOST turn.lem.test; clear_cp; }
# STUN dead: the self-check run (what the timer runs) exits 0, logs its
# notice and no WARNING, "warnings:" stays empty, /healthz stays 200.
c_stun_health() {
  local out rc=0 st=0
  clear_cp >/dev/null 2>&1
  setenv "$STAGE/cp.env" LEM_TURN_HOST nostun.lem.test
  out="$(cp_x "$SELFCHECK" 2>&1)" || st=$?
  [ "$st" = 0 ] || { echo "the self-check exited $st with STUN dead: $out"; rc=1; }
  grep -q "NOTICE: STUN at nostun.lem.test:3478" <<<"$out" || { echo "no NOTICE line: $out"; rc=1; }
  if grep -q "WARNING" <<<"$out"; then echo "a WARNING with STUN dead: $out"; rc=1; fi
  out="$(cp_x "$SELFCHECK" status 2>&1)"
  grep -qx "warnings: " <<<"$out" || { echo "warnings not empty with STUN dead: $out"; rc=1; }
  tb curl -fsS -o /dev/null --cacert /certs/ca.crt https://app.lem.test/healthz || { echo "/healthz not 200 with STUN dead"; rc=1; }
  setenv "$STAGE/cp.env" LEM_TURN_HOST turn.lem.test
  return "$rc"
}
# The plant: the STUN check put back among the warnings.
p_stun_health() {
  rm -rf "$PLANT_BIN" && cp -r deploy/bin "$PLANT_BIN"
  sed -i 's/^  local IFS=.;.$/  [ "$LEM_ROLE" != cp ] || { local s; s="$(lem_stun_problem)"; [ -z "$s" ] || w+=("$s"); }\n&/' "$PLANT_BIN/lem-selfcheck"
  if cmp -s deploy/bin/lem-selfcheck "$PLANT_BIN/lem-selfcheck"; then echo "plant: warnings() unchanged"; return 1; fi
  SELFCHECK="$PLANT_BIN/lem-selfcheck"
}
say "the self-check: the relay's STUN from the CP"
plant "STUN silent (self-check)" "unresolvable, then silent: a notice naming it" "lem-selfcheck without the STUN check" p_stun_notice r_stun c_stun_notice
plant "STUN silent leaves /healthz alone" "self-check exits 0, no WARNING, warnings empty, /healthz 200" "the STUN check among the warnings" p_stun_health r_stun c_stun_health


# ---- the Route 53 policy ------------------------------------------------------------------------------
policy_plant() { # a jq filter applied to the rendered policy
  mkdir -p "$STAGE/plant/fakeaws"
  docker run --rm -i --network none "$(image_of tools)" jq "$1" <"$STAGE/world-fakeaws/route53-acme-policy.json" \
    >"$STAGE/plant/fakeaws/route53-acme-policy.json"
  cmp -s "$STAGE/world-fakeaws/route53-acme-policy.json" "$STAGE/plant/fakeaws/route53-acme-policy.json" && return 1
  seed "$WORLD" fakeaws-etc "$STAGE/plant/fakeaws" 0:0 0755 0644
  "${WORLDC[@]}" restart fakeaws >/dev/null
  fakeaws_ready
}
policy_restore() {
  seed "$WORLD" fakeaws-etc "$STAGE/world-fakeaws" 0:0 0755 0644
  "${WORLDC[@]}" restart fakeaws >/dev/null
  fakeaws_ready
}
FAE='.Statement[0].Condition["ForAllValues:StringEquals"]'
p_types() { policy_plant "del($FAE[\"route53:ChangeResourceRecordSetsRecordTypes\"])"; }
p_names() { policy_plant "del($FAE[\"route53:ChangeResourceRecordSetsNormalizedRecordNames\"])"; }
p_actions() { policy_plant "del($FAE[\"route53:ChangeResourceRecordSetsActions\"])"; }
p_source() { policy_plant 'del(.Statement[].Condition.IpAddress)'; }
p_lookup() { policy_plant '.Statement += [{"Effect": "Allow", "Action": "route53:ListHostedZonesByName", "Resource": "*"}]'; }
say "plants: the Route 53 key's policy"
plant "Route 53: TXT records only" "UPSERT A _acme-challenge.app: 403" "RecordTypes condition removed" p_types policy_restore r53_types
plant "Route 53: the two challenge names" "UPSERT TXT _acme-challenge.turn: 403" "NormalizedRecordNames condition removed" p_names policy_restore r53_names
plant "Route 53: UPSERT and DELETE only" "CREATE TXT _acme-challenge.app: 403" "Actions condition removed" p_actions policy_restore r53_actions
plant "Route 53: from the CP's address only" "the same change from another address: 403" "aws:SourceIp conditions removed" p_source policy_restore r53_source
plant "Route 53: no zone listing" "ListHostedZonesByName: 403" "ListHostedZonesByName allowed" p_lookup policy_restore r53_lookup

lane_join b1

fi # half 1

# ==== half 2 (BUNDLE_PART=2): the TURN host's self-check, the byte stop, renewal, CAA, the restore
# gate, the failure signal, backup and restore =====================================================
if part 2; then

# ---- the self-check on the TURN host, its warning signals and the byte stop ---------------------------
# (The CP's self-check checks run in half 1, which is shorter.)
SELFCHECK=deploy/bin/lem-selfcheck
# A TCP connection was made (a stopped container's address times out rather
# than refusing, so the exit status alone cannot tell).
port_open() { [ "$(tb curl -s -o /dev/null --connect-timeout 2 --max-time 3 -w '%{time_connect}' "telnet://$1" </dev/null 2>/dev/null)" != 0.000000 ]; }

# ---- renewal: a reload when, and only when, the certificate changed ----------------------------------------
RENEW=deploy/bin/lem-renew
c_reload_cp() {
  local a b
  a="$(serial "$N.20" app.lem.test)"
  cp_x "$RENEW" --renew-force >>"$OUT/renew-cp.log" 2>&1 || return 1
  sleep 2
  b="$(serial "$N.20" app.lem.test)"
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" != "$b" ]
}
c_reload_turn() {
  local a b
  a="$(serial "$N.30" turn.lem.test)"
  turn_x "$RENEW" --renew-force >>"$OUT/renew-turn.log" 2>&1 || return 1
  sleep 2
  b="$(serial "$N.30" turn.lem.test)"
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" != "$b" ]
}
p_renew_cp() { bin_plant lem-renew 'kill --signal HUP nginx' && RENEW="$PLANT_BIN/lem-renew"; }
p_renew_turn() { bin_plant lem-renew 'kill --signal USR2 coturn' && RENEW="$PLANT_BIN/lem-renew"; }
r_renew_cp() { RENEW=deploy/bin/lem-renew; "${CPC[@]}" kill --signal HUP nginx >/dev/null; }
r_renew_turn() { RENEW=deploy/bin/lem-renew; "${TURNC[@]}" kill --signal USR2 coturn >/dev/null; }
say "renewal"
a="$(serial "$N.20" app.lem.test)"
if [ "$(cp_x deploy/bin/lem-renew 2>&1 | tee -a "$OUT/renew-cp.log" | grep -c 'unchanged; nothing reloaded' || true)" != 0 ] && [ "$(serial "$N.20" app.lem.test)" = "$a" ]; then
  row "renewal: nothing due, nothing reloaded" "lem-renew twice: same serial" "-" "pass"
else fail "a renewal that was not due changed something"; row "renewal: nothing due, nothing reloaded" "lem-renew twice: same serial" "-" "FAIL"; fi
# Planted and restored only (as PLANT_NO_BEFORE says): the restore puts the
# real lem-renew back, and the check sets up what it needs itself.
PLANT_NO_BEFORE=1 plant "renewal reloads coturn (SIGUSR2)" "a forced renewal changes coturn's serial" "lem-renew sends no SIGUSR2" p_renew_turn r_renew_turn c_reload_turn

# ---- CAA: the values the runbook publishes come from the registered accounts ---------------------
# pebble checks no CAA, so this is a static check, without a plant: the CAA
# lines lem-acme-account prints name each account lego registered, with the
# instance's method, at the instance's names, and the two instances'
# accounts differ.
caa_check() {
  local cp turn
  cp="$(cp_x deploy/bin/lem-acme-account --print 2>/dev/null)" && turn="$(turn_x deploy/bin/lem-acme-account --print 2>/dev/null)" || return 1
  echo "$cp" "$turn"
  local cpu tu
  cpu="$(sed -n 's/^account //p' <<<"$cp")"
  tu="$(sed -n 's/^account //p' <<<"$turn")"
  [ -n "$cpu" ] && [ -n "$tu" ] && [ "$cpu" != "$tu" ] || return 1
  for u in $cpu; do
    for l in "CAA app.lem.test. 0 issue \"letsencrypt.org;validationmethods=dns-01;accounturi=$u\"" \
      "CAA lemhost.test. 0 issue \"letsencrypt.org;validationmethods=dns-01;accounturi=$u\"" \
      "CAA lemhost.test. 0 issuewild \"letsencrypt.org;validationmethods=dns-01;accounturi=$u\""; do
      grep -qxF "$l" <<<"$cp" || return 1
    done
  done
  for u in $tu; do
    grep -qxF "CAA turn.lem.test. 0 issue \"letsencrypt.org;validationmethods=http-01;accounturi=$u\"" <<<"$turn" || return 1
  done
  # The change batches the runbook sends: valid JSON, CREATE only, the
  # names and values above, one batch per zone (the frames' domain is
  # another zone: docs/operations/frame-domain.md).
  local jq_img
  jq_img="$(image_of tools)"
  cp_x deploy/bin/lem-acme-account --route53-batch 2>/dev/null | docker run --rm -i --network none "$jq_img" jq -e \
    '[.Changes[] | select(.Action == "CREATE" and .ResourceRecordSet.Type == "CAA") | .ResourceRecordSet.Name] == ["app.lem.test."]' || return 1
  cp_x deploy/bin/lem-acme-account --route53-batch-origin 2>/dev/null | docker run --rm -i --network none "$jq_img" jq -e \
    --arg u "$(head -1 <<<"$cpu")" '[.Changes[] | select(.Action == "CREATE" and .ResourceRecordSet.Type == "CAA") | .ResourceRecordSet.Name] == ["lemhost.test."]
      and ([.Changes[0].ResourceRecordSet.ResourceRecords[].Value] | index("0 issuewild \"letsencrypt.org;validationmethods=dns-01;accounturi=" + $u + "\"") != null)' || return 1
  turn_x deploy/bin/lem-acme-account --route53-batch 2>/dev/null | docker run --rm -i --network none "$jq_img" jq -e \
    '[.Changes[] | .ResourceRecordSet.Name] == ["turn.lem.test."]' || return 1
}
if caa_check >>"$OUT/caa.log" 2>&1; then row "CAA values from the accounts" "lem-acme-account --print on both" "(none: pebble checks no CAA)" "pass"
else fail "CAA values (caa.log)"; row "CAA values from the accounts" "lem-acme-account --print on both" "(none: pebble checks no CAA)" "FAIL"; fi

# ---- the TURN host's self-check, its firewall stop and byte stop, beside the CP's sections --------
# These use the TURN stack, turn.env and the TURN host's state files alone,
# by address (no name to resolve), and no probe: they run in the background
# while the CP's renewals, the frames' domain and the restore gate (which
# use the CP stack, cp.env and fakeaws) run here. The relay's STUN check and
# coturn's renewal, which need coturn up and fakeaws, ran before; the failure
# signal and the restores, which use both stacks or the probe, run after.
lane_t2() {
# The plants below run planted and restored only: each restore puts back
# the real script and the TURN host's state (warnings cleared, the firewall
# loaded and installed, no stop's mark, coturn and the listener up), and
# each check starts by setting up the state it needs itself, so the
# restored run is the run a check before the plant would make.
PLANT_NO_BEFORE=1
c_warn_listener() {
  # From a known state: the listener up, no warning.
  setenv "$STAGE/turn.env" LEM_DISK_WARN_PCT 100
  "${TURNC[@]}" up --detach warn >/dev/null 2>&1
  for i in $(seq 1 80); do port_open "$N.31:9201" && break; sleep 0.25; done
  setenv "$STAGE/turn.env" LEM_DISK_WARN_PCT 0
  turn_x "$SELFCHECK" >/dev/null 2>&1
  ! port_open "$N.31:9201"
}
r_warn_listener() {
  SELFCHECK=deploy/bin/lem-selfcheck
  setenv "$STAGE/turn.env" LEM_DISK_WARN_PCT 100
  turn_x deploy/bin/lem-selfcheck
  for i in $(seq 1 80); do port_open "$N.31:9201" && return 0; sleep 0.25; done
  return 1
}
p_sc_warn() { bin_plant lem-selfcheck 'lem_compose stop warn' && SELFCHECK="$PLANT_BIN/lem-selfcheck"; }
say "the self-check: the TURN warning listener"
plant "TURN warning listener closes" "TCP :9201 refused while a warning holds" "lem-selfcheck never stops the listener" p_sc_warn r_warn_listener c_warn_listener
# The port floor rising above 443 after a reboot (coturn started by Docker's
# restart policy, not lem-up) is a warning: the listener closes.
c_floor_warn() {
  local rc=0
  setenv "$STAGE/turn.env" LEM_DISK_WARN_PCT 100
  "${TURNC[@]}" up --detach warn >/dev/null 2>&1
  for i in $(seq 1 80); do port_open "$N.31:9201" && break; sleep 0.25; done
  printf '1024\n' >"$STAGE/turn-port-floor"
  turn_x "$SELFCHECK" status 2>&1 | grep -q "ip_unprivileged_port_start is 1024, above 443" || { echo "no floor warning"; rc=1; }
  turn_x "$SELFCHECK" >/dev/null 2>&1
  if port_open "$N.31:9201"; then echo "the listener stayed open on a floor of 1024"; rc=1; fi
  printf '443\n' >"$STAGE/turn-port-floor"
  return "$rc"
}
r_floor_warn() { printf '443\n' >"$STAGE/turn-port-floor"; r_warn_listener; }
p_floor_warn() { bin_plant lem-selfcheck 'above 443: coturn cannot bind 443' && SELFCHECK="$PLANT_BIN/lem-selfcheck"; }
plant "the TURN host's port floor (self-check)" "a floor of 1024: a warning, :9201 refused" "lem-selfcheck without the floor test" p_floor_warn r_floor_warn c_floor_warn
# The host firewall's rules for coturn gone (another firewall's flush
# ruleset, a failed load at boot, or a host provisioned before the own-host
# rules) is a warning: the listener closes.
c_fw_warn() {
  local rc=0 l
  for l in flushed old; do
    setenv "$STAGE/turn.env" LEM_DISK_WARN_PCT 100
    cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
    "${TURNC[@]}" up --detach warn >/dev/null 2>&1
    for i in $(seq 1 80); do port_open "$N.31:9201" && break; sleep 0.25; done
    port_open "$N.31:9201" || { echo "the listener did not open with the firewall loaded"; rc=1; }
    if turn_x "$SELFCHECK" status 2>&1 | grep -q "the host firewall's rules"; then echo "a firewall warning with the firewall loaded"; rc=1; fi
    cp "$STAGE/turn-nft-$l" "$STAGE/turn-nft-output"
    turn_x "$SELFCHECK" status 2>&1 | grep -q "the host firewall's rules for coturn: " || { echo "no firewall warning ($l)"; rc=1; }
    turn_x "$SELFCHECK" >/dev/null 2>&1
    if port_open "$N.31:9201"; then echo "the listener stayed open with the firewall $l"; rc=1; fi
  done
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  return "$rc"
}
r_fw_warn() { cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"; r_warn_listener; }
p_fw_warn() { bin_plant lem-selfcheck "w+=(\"the host firewall's rules for coturn" && SELFCHECK="$PLANT_BIN/lem-selfcheck"; }
plant "the host firewall loaded (self-check)" "flushed, or no own-host rules: a warning, :9201 refused" "lem-selfcheck without the firewall test" p_fw_warn r_fw_warn c_fw_warn
r_warn_listener >/dev/null 2>&1 || true

bytes() { printf '%s\n' "$1" >"$STAGE/netstats/rx_bytes"; printf '%s\n' "$2" >"$STAGE/netstats/tx_bytes"; }
coturn_up() { [ "$(docker inspect --format '{{.State.Running}}' "$TURN-coturn-1" 2>/dev/null)" = true ]; }
# The firewall stop: whoever starts coturn without
# the host firewall's rules (Docker's restart policy at a boot whose nft
# load failed, or after a crash), one self-check stops it; the byte stop's
# lift does not start it while they are missing; with them back, the next
# self-check starts it again.
FWSC=deploy/bin/lem-selfcheck
c_fw_stops() {
  local rc=0 m
  m="$(date -u +%Y-%m)"
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  rm -f "$STAGE/turn-state/firewall-stop" "$STAGE"/turn-state/stopped-*
  "${TURNC[@]}" up --detach coturn >/dev/null 2>&1
  for i in $(seq 1 40); do coturn_up && break; sleep 0.25; done
  coturn_up || { echo "coturn did not start"; return 1; }
  cp "$STAGE/turn-nft-flushed" "$STAGE/turn-nft-output"
  turn_x "$FWSC" >/dev/null 2>&1
  if coturn_up; then echo "coturn still runs after a self-check with the firewall flushed"; rc=1; fi
  # The byte stop lifting (its mark, the count under the limit) meanwhile.
  : >"$STAGE/turn-state/stopped-$m"
  turn_x "$FWSC" >/dev/null 2>&1
  [ ! -e "$STAGE/turn-state/stopped-$m" ] || { echo "the byte stop did not lift"; rc=1; }
  sleep 2
  if coturn_up; then echo "the byte stop's lift started coturn with the firewall flushed"; rc=1; fi
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  turn_x "$FWSC" >/dev/null 2>&1
  for i in $(seq 1 40); do coturn_up && break; sleep 0.25; done
  coturn_up || { echo "coturn did not come back with the firewall loaded"; rc=1; }
  [ ! -e "$STAGE/turn-state/firewall-stop" ] || { echo "the firewall stop's mark stayed"; rc=1; }
  return "$rc"
}
r_fw_stops() {
  FWSC=deploy/bin/lem-selfcheck
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  rm -f "$STAGE/turn-state/firewall-stop" "$STAGE"/turn-state/stopped-*
  "${TURNC[@]}" up --detach coturn >/dev/null 2>&1
  r_warn_listener
}
p_fw_stop() { bin_plant lem-selfcheck 'lem_stop_service coturn # the firewall stop' && FWSC="$PLANT_BIN/lem-selfcheck"; }
p_fw_bytelift() { bin_plant lem-selfcheck 'the firewall stop holds: coturn stays stopped' && FWSC="$PLANT_BIN/lem-selfcheck"; }
p_fw_lift() { bin_plant lem-selfcheck 'lem_compose up --detach coturn && started=1 # the firewall stop lifted' && FWSC="$PLANT_BIN/lem-selfcheck"; }
say "the self-check: the firewall stop"
plant "firewall stop: coturn stopped" "started without the rules: one self-check stops it" "lem-selfcheck never stops coturn for the firewall" p_fw_stop r_fw_stops c_fw_stops
plant "firewall stop: no byte lift past it" "the byte stop lifting: coturn stays stopped" "byte_lift without the firewall stop's check" p_fw_bytelift r_fw_stops c_fw_stops
plant "firewall stop: lifted" "the rules back: the next self-check starts coturn" "lem-selfcheck never lifts the firewall stop" p_fw_lift r_fw_stops c_fw_stops

# An upgrade half done: the bundle extracted, its
# template with the own-host rules, provision.sh not yet run, so the rules
# loaded are those installed before (here: from before the own-host
# rules). The self-check warns and stops nothing; lem-up refuses and
# leaves a running coturn alone; nothing starts a stopped coturn on them
# (lem-up, the firewall stop's lift, the byte stop's lift); provision.sh
# done (the template's installed and loaded), the next self-check starts it.
PENDSC=deploy/bin/lem-selfcheck PENDUP=deploy/bin/lem-up
c_fw_pending() {
  local rc=0 m out
  m="$(date -u +%Y-%m)"
  fw_installed old
  cp "$STAGE/turn-nft-old" "$STAGE/turn-nft-output"
  rm -f "$STAGE/turn-state/firewall-stop" "$STAGE"/turn-state/stopped-*
  "${TURNC[@]}" up --detach coturn >/dev/null 2>&1
  for i in $(seq 1 40); do coturn_up && break; sleep 0.25; done
  coturn_up || { echo "coturn did not start"; return 1; }
  out="$(turn_x "$PENDSC" status 2>&1 || true)"
  grep -q "the host firewall's rules for coturn: .*run sudo deploy/host/provision.sh" <<<"$out" ||
    { echo "no warning naming provision.sh"; rc=1; }
  turn_x "$PENDSC" >/dev/null 2>&1
  sleep 1
  coturn_up || { echo "the self-check stopped coturn on the installed rules"; rc=1; }
  [ ! -e "$STAGE/turn-state/firewall-stop" ] || { echo "the self-check set the firewall stop on the installed rules"; rc=1; }
  if out="$(turn_x "$PENDUP" 2>&1)"; then echo "lem-up went ahead on the installed rules"; rc=1; fi
  grep -q "provision.sh" <<<"$out" || { echo "lem-up did not say to run provision.sh: $(tail -n 2 <<<"$out")"; rc=1; }
  coturn_up || { echo "lem-up stopped a running coturn on the installed rules"; rc=1; }
  "${TURNC[@]}" stop coturn >/dev/null 2>&1
  turn_x "$PENDUP" >/dev/null 2>&1 || true
  sleep 2
  if coturn_up; then echo "lem-up started coturn on rules older than the template's"; rc=1; fi
  "${TURNC[@]}" stop coturn >/dev/null 2>&1
  : >"$STAGE/turn-state/firewall-stop"
  : >"$STAGE/turn-state/stopped-$m"
  turn_x "$PENDSC" >/dev/null 2>&1
  sleep 2
  if coturn_up; then echo "the self-check (a lift) started coturn on rules older than the template's"; rc=1; fi
  [ -e "$STAGE/turn-state/firewall-stop" ] || { echo "the firewall stop's mark went on older rules"; rc=1; }
  fw_installed
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  turn_x "$PENDSC" >/dev/null 2>&1
  for i in $(seq 1 40); do coturn_up && break; sleep 0.25; done
  coturn_up || { echo "coturn did not come back after provision.sh"; rc=1; }
  [ ! -e "$STAGE/turn-state/firewall-stop" ] || { echo "the firewall stop's mark stayed after provision.sh"; rc=1; }
  return "$rc"
}
r_fw_pending() { PENDSC=deploy/bin/lem-selfcheck PENDUP=deploy/bin/lem-up; fw_installed; r_fw_stops; }
p_pend_stop() { bin_sed lem-selfcheck 's/^  \[ "\$FW_STATE" = stop \] || return 0$/  [ "$FW_STATE" != ok ] || return 0/' && PENDSC="$PLANT_BIN/lem-selfcheck"; }
p_pend_lift() { bin_sed lem-selfcheck 's/^fw_loaded() {.*}$/fw_loaded() { true; }/' && PENDSC="$PLANT_BIN/lem-selfcheck"; }
p_pend_up() { bin_plant lem-up "this bundle's host firewall is not loaded yet" && PENDUP="$PLANT_BIN/lem-up"; }
p_pend_upstop() { bin_sed lem-up "/this bundle's host firewall is not loaded yet/i\\      lem_stop_service coturn # PLANT" && PENDUP="$PLANT_BIN/lem-up"; }
say "the self-check and lem-up: an upgrade before provision.sh"
plant "upgrade: the self-check warns only" "installed rules loaded, older template: coturn stays up" "the self-check stops coturn on them" p_pend_stop r_fw_pending c_fw_pending
plant "upgrade: no lift on older rules" "a firewall or byte stop lifting: coturn stays stopped" "fw_loaded always true" p_pend_lift r_fw_pending c_fw_pending
plant "upgrade: lem-up refuses" "older rules: lem-up refused, coturn not started" "lem-up without the refusal" p_pend_up r_fw_pending c_fw_pending
plant "upgrade: lem-up leaves coturn" "older rules: a running coturn left running" "lem-up stops coturn on them" p_pend_upstop r_fw_pending c_fw_pending

# "pending" only for an earlier Lem template's chain: an installed and
# loaded chain that is empty (its hook alone) or
# has a rule the template lacks (an accept before the drops) is a stop.
# The pre-amendment chain (the metadata rule alone) stays pending:
# c_fw_pending above.
NARROWSC=deploy/bin/lem-selfcheck
c_fw_narrow() {
  local rc=0 v out
  for v in empty accept; do
    fw_installed "$v"
    cp "$STAGE/turn-nft-$v" "$STAGE/turn-nft-output"
    rm -f "$STAGE/turn-state/firewall-stop" "$STAGE"/turn-state/stopped-*
    "${TURNC[@]}" up --detach coturn >/dev/null 2>&1
    for i in $(seq 1 40); do coturn_up && break; sleep 0.25; done
    turn_x "$NARROWSC" >/dev/null 2>&1
    sleep 1
    if coturn_up; then echo "coturn still runs on an installed $v chain"; rc=1; fi
    out="$(turn_x "$NARROWSC" status 2>&1 || true)"
    grep -q "not an earlier Lem template's" <<<"$out" || { echo "no stop reason for an installed $v chain"; rc=1; }
  done
  fw_installed
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  return "$rc"
}
r_fw_narrow() { NARROWSC=deploy/bin/lem-selfcheck; fw_installed; r_fw_stops; }
p_fw_narrow() { bin_sed lem-common.sh 's/^  \[ -n "\$hook" \] && \[ -n "\$meta" \] || return 1$/  return 0/' && NARROWSC="$PLANT_BIN/lem-selfcheck"; }
plant "pending: earlier templates only" "an empty or extra-rule chain installed: a stop" "any installed chain counts as pending" p_fw_narrow r_fw_narrow c_fw_narrow

# A firewall check that answers nothing (it failed part-way) is a stop in
# the self-check, as in lem-up: a copy of deploy/bin whose
# lem_turn_firewall_state prints nothing.
UNK_PLANT=""
c_fw_unknown() {
  local rc=0 out
  rm -rf "$STAGE/unk" && mkdir -p "$STAGE/unk" && cp -r deploy/bin "$STAGE/unk/bin"
  printf '%s\n' 'lem_turn_firewall_state() { :; }' >>"$STAGE/unk/bin/lem-common.sh"
  if [ -n "$UNK_PLANT" ]; then sed -i '/# an unknown state$/d' "$STAGE/unk/bin/lem-selfcheck"; fi
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  rm -f "$STAGE/turn-state/firewall-stop" "$STAGE"/turn-state/stopped-*
  "${TURNC[@]}" up --detach coturn >/dev/null 2>&1
  for i in $(seq 1 40); do coturn_up && break; sleep 0.25; done
  turn_x "$STAGE/unk/bin/lem-selfcheck" >/dev/null 2>&1
  sleep 1
  if coturn_up; then echo "coturn still runs when the firewall check answers nothing"; rc=1; fi
  out="$(turn_x "$STAGE/unk/bin/lem-selfcheck" status 2>&1 || true)"
  grep -q "the check gave no answer" <<<"$out" || { echo "no reason given"; rc=1; }
  return "$rc"
}
p_fw_unknown() { UNK_PLANT=1; }
r_fw_unknown() { UNK_PLANT=""; r_fw_stops; }
plant "firewall stop: no answer" "the check answers nothing: coturn stopped" "an unknown state read as warn-only" p_fw_unknown r_fw_unknown c_fw_unknown

# A failed start keeps the firewall stop's mark, so the next run starts
# coturn: the self-check's lift and lem-up, each
# with a docker whose `up` fails, then with the real one.
FWSC2=deploy/bin/lem-selfcheck FWUP2=deploy/bin/lem-up
c_fw_retry() {
  local rc=0
  fw_installed
  cp "$STAGE/turn-nft-loaded" "$STAGE/turn-nft-output"
  rm -f "$STAGE"/turn-state/stopped-*
  "${TURNC[@]}" stop coturn >/dev/null 2>&1
  : >"$STAGE/turn-state/firewall-stop"
  PATH="$STAGE/faildocker:$PATH" turn_x "$FWSC2" >/dev/null 2>&1 || true
  [ -e "$STAGE/turn-state/firewall-stop" ] || { echo "self-check: a failed start removed the firewall stop's mark"; rc=1; }
  turn_x "$FWSC2" >/dev/null 2>&1
  for i in $(seq 1 40); do coturn_up && break; sleep 0.25; done
  coturn_up || { echo "self-check: the next run did not start coturn"; rc=1; }
  "${TURNC[@]}" stop coturn >/dev/null 2>&1
  : >"$STAGE/turn-state/firewall-stop"
  PATH="$STAGE/faildocker:$PATH" turn_x "$FWUP2" >/dev/null 2>&1 || true
  [ -e "$STAGE/turn-state/firewall-stop" ] || { echo "lem-up: a failed start removed the firewall stop's mark"; rc=1; }
  turn_x "$FWUP2" >/dev/null 2>&1 || { echo "lem-up refused with the rules loaded"; rc=1; }
  [ ! -e "$STAGE/turn-state/firewall-stop" ] || { echo "lem-up: the mark stayed after a start"; rc=1; }
  coturn_up || { echo "lem-up did not start coturn"; rc=1; }
  return "$rc"
}
r_fw_retry() { FWSC2=deploy/bin/lem-selfcheck FWUP2=deploy/bin/lem-up; r_fw_stops; }
p_retry_sc() { bin_sed lem-selfcheck '/# the firewall stop lifted$/i\  rm -f "$FW_MARK" # PLANT' && FWSC2="$PLANT_BIN/lem-selfcheck"; }
p_retry_up() { bin_sed lem-up '0,/^  lem_turn_addresses$/s//  rm -f "$LEM_STATE_DIR\/firewall-stop" # PLANT\n  lem_turn_addresses/' && FWUP2="$PLANT_BIN/lem-up"; }
plant "firewall stop: a failed lift" "docker up fails: the mark stays, the next run starts" "the mark removed before the start" p_retry_sc r_fw_retry c_fw_retry
plant "lem-up: a failed start" "docker up fails: the mark stays" "lem-up removes the mark before the start" p_retry_up r_fw_retry c_fw_retry
c_bytestop() {
  # From a known state: coturn up, nothing counted.
  "${TURNC[@]}" up --detach coturn >/dev/null 2>&1
  for i in $(seq 1 80); do coturn_up && port_open "$N.30:443" && break; sleep 0.25; done
  rm -rf "$STAGE/turn-state" && bytes 0 0 && turn_x "$SELFCHECK" >/dev/null 2>&1 || return 1
  bytes 500000000000 399000000000 && turn_x "$SELFCHECK" >/dev/null 2>&1
  coturn_up || { echo "byte stop: coturn stopped at 899 GB"; return 1; }
  bytes 500000000000 402000000000 && turn_x "$SELFCHECK" >/dev/null 2>&1
  ! coturn_up && ! port_open "$N.30:443"
}
r_bytestop() {
  SELFCHECK=deploy/bin/lem-selfcheck
  setenv "$STAGE/turn.env" LEM_BYTE_STOP_GB 2000
  turn_x deploy/bin/lem-selfcheck
  setenv "$STAGE/turn.env" LEM_BYTE_STOP_GB 900
  rm -rf "$STAGE/turn-state"
  bytes 0 0
  turn_x deploy/bin/lem-selfcheck
  for i in $(seq 1 80); do coturn_up && port_open "$N.30:443" && return 0; sleep 0.25; done
  return 1
}
p_bytestop() { bin_plant lem-selfcheck 'lem_stop_service coturn' && SELFCHECK="$PLANT_BIN/lem-selfcheck"; }
say "the byte stop"
plant "the byte stop (900 GB)" "899 GB: up; 902 GB: coturn stopped, :443 refused" "lem-selfcheck never stops coturn" p_bytestop r_bytestop c_bytestop
r_bytestop >/dev/null 2>&1 || true
# It holds across lem-up, and a seeded count (a rebuilt instance) trips it.
bytes 0 0 && rm -rf "$STAGE/turn-state" && turn_x deploy/bin/lem-selfcheck >/dev/null 2>&1
turn_x deploy/bin/lem-selfcheck seed 901 >/dev/null 2>&1 && turn_x deploy/bin/lem-selfcheck >/dev/null 2>&1
turn_x deploy/bin/lem-up >/dev/null 2>&1 || true
if ! coturn_up; then row "the byte stop: seed and lem-up" "seed 901 GB; lem-up leaves coturn down" "-" "pass"
else fail "the byte stop did not hold across lem-up after a seed"; row "the byte stop: seed and lem-up" "seed 901 GB; lem-up leaves coturn down" "-" "FAIL"; fi
r_bytestop >/dev/null 2>&1 || fail "coturn did not come back after the byte stop was lifted"

# lem-acme-account on the TURN host with the relay's addresses left to the
# instance metadata, as lightsail.md's lem.env does (first deployment,
# 2026-11-29): the compose file needs them for every service. The metadata
# service is $STAGE/imds-curl-turn, curl's stand-in.
cat >"$STAGE/imds-curl-turn" <<EOF
#!/bin/sh
case "\$*" in
  *"-X PUT"*/api/token*) echo tok-turn ;;
  *"X-aws-ec2-metadata-token: tok-turn"*/meta-data/public-ipv4*) echo $N.30 ;;
  *"X-aws-ec2-metadata-token: tok-turn"*/meta-data/local-ipv4*) echo $N.30 ;;
  *) exit 22 ;;
esac
EOF
chmod 0755 "$STAGE/imds-curl-turn"
ACMEACCT=deploy/bin/lem-acme-account
c_acme_turn() {
  local rc=0 out
  setenv "$STAGE/turn.env" LEM_TURN_PUBLIC_IP ""
  setenv "$STAGE/turn.env" LEM_TURN_PRIVATE_IP ""
  rm -f "$STAGE/turn-state/turn-addresses"
  out="$(turn_x env LEM_IMDS_CURL="$STAGE/imds-curl-turn" "$ACMEACCT" --print 2>&1)" || rc=1
  echo "$out"
  grep -q '^CAA turn.lem.test. 0 issue "letsencrypt.org;validationmethods=http-01;accounturi=' <<<"$out" || rc=1
  setenv "$STAGE/turn.env" LEM_TURN_PUBLIC_IP "$N.30"
  setenv "$STAGE/turn.env" LEM_TURN_PRIVATE_IP "$N.30"
  return "$rc"
}
p_acme_turn() { bin_plant lem-acme-account 'lem_turn_addresses' && ACMEACCT="$PLANT_BIN/lem-acme-account"; }
r_acme_turn() { ACMEACCT=deploy/bin/lem-acme-account; }
unset PLANT_NO_BEFORE
plant "lem-acme-account on the TURN host" "addresses from the metadata: --print works" "lem-acme-account without lem_turn_addresses" p_acme_turn r_acme_turn c_acme_turn
}
lane t2 lane_t2

# Planted and restored only (as PLANT_NO_BEFORE says): the restore puts the
# real lem-renew back, and the check sets up what it needs itself.
PLANT_NO_BEFORE=1 plant "renewal reloads nginx" "a forced renewal changes the served serial" "lem-renew sends no SIGHUP" p_renew_cp r_renew_cp c_reload_cp
# Only a matching pair is loaded: a deploy hook in lego's own run replaces
# the new key with another P-384 key, as a half-written pair would leave
# it. lem-renew must exit non-zero, say so and reload nothing (the served
# serial stays); a plain forced renewal then puts a matching pair back.
# (nginx itself refuses a mismatched pair on SIGHUP and keeps the old one;
# what the check prevents is a pair that a later restart cannot load.)
c_pair() {
  local a b out rc=0
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-384 2>/dev/null |
    in_vol "$CP" lego-data 'cat >/d/lem-other.key && printf "cp /data/lem-other.key /data/certificates/cp.key\n" >/d/lem-mismatch.sh &&
      chown 64101:64101 /d/lem-other.key /d/lem-mismatch.sh && chmod 0600 /d/lem-other.key'
  a="$(serial "$N.20" app.lem.test)"
  if out="$(cp_x "$RENEW" --renew-force --deploy-hook "sh /data/lem-mismatch.sh" 2>&1)"; then
    echo "lem-renew exited 0 with a mismatched pair"
    rc=1
  fi
  echo "$out"
  grep -q "do not match: nothing reloaded" <<<"$out" || { echo "lem-renew did not say the pair does not match"; rc=1; }
  sleep 2
  b="$(serial "$N.20" app.lem.test)"
  { [ -n "$a" ] && [ "$a" = "$b" ]; } || { echo "the served certificate changed ($a -> $b)"; rc=1; }
  in_vol "$CP" lego-data 'rm -f /d/lem-other.key /d/lem-mismatch.sh'
  cp_x "$RENEW" --renew-force >>"$OUT/renew-cp.log" 2>&1 || { echo "the forced renewal after it failed"; rc=1; }
  return "$rc"
}
p_pair() { bin_plant lem-renew 'pair_ok ||' && RENEW="$PLANT_BIN/lem-renew"; }
r_pair() { RENEW=deploy/bin/lem-renew; }
PLANT_NO_BEFORE=1 plant "renewal: only a matching pair loaded" "key replaced after lego: exit != 0, no reload" "lem-renew without the key/certificate match" p_pair r_pair c_pair

# lem-renew --fresh: staging, then production (first deployment, 2026-11-29).
# A certificate not due is replaced and served; when lego fails, lem-renew
# exits non-zero and the previous certificate is back, still served after a
# restart.
RENEW=deploy/bin/lem-renew
a="$(serial "$N.20" app.lem.test)"
if cp_x "$RENEW" --fresh >>"$OUT/renew-fresh.log" 2>&1 && b="$(serial "$N.20" app.lem.test)" && [ -n "$b" ] && [ "$b" != "$a" ]; then
  row "renewal: --fresh issues anew" "a certificate not due: replaced and served" "-" "pass"
else fail "lem-renew --fresh (renew-fresh.log)"; row "renewal: --fresh issues anew" "a certificate not due: replaced and served" "-" "FAIL"; fi
# Helpers: lego's data directory, as lego's user; this CP's certificate in place.
lego_sh() { cp_x bash -c '. deploy/bin/lem-common.sh && lem_load && lem_compose --progress quiet --profile acme run --rm --no-deps -T --entrypoint sh lego -c "$1"' _ "$1"; }
cert_present() { cp_x bash -c '. deploy/bin/lem-common.sh && lem_load && lem_cert_cat' 2>/dev/null | grep -q 'BEGIN CERTIFICATE'; }
CA_GOOD=https://pebble.lem.test:14000/dir
# A CA lego cannot use: pebble answers 404 for this path at once. (A closed
# port would do too, but lego retries a refused connection five times over
# about 30 s, on each of the six runs that need it to fail.)
CA_FAIL=https://pebble.lem.test:14000/lem-no-directory
# still_served SERIAL: the certificate in place, and nginx serves SERIAL after a restart.
still_served() {
  cert_present || { echo "no certificate in certificates/"; return 1; }
  restart_nginx 2>&1
  wait_healthz || return 1
  [ "$(serial "$N.20" app.lem.test)" = "$1" ] || { echo "nginx no longer serves the previous certificate"; return 1; }
}
# r_fresh: the CA back, a certificate in place, no certificates.replaced/ left.
r_fresh() {
  RENEW=deploy/bin/lem-renew
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "$CA_GOOD"
  docker rm -f "$CP-hang" >/dev/null 2>&1
  lego_sh 'cd /data && if [ ! -e certificates/cp.crt ] && [ -e certificates.replaced/cp.crt ]; then mv -f certificates.replaced/cp.* certificates/; fi; rm -rf certificates.replaced' >/dev/null 2>&1
  cert_present || cp_x deploy/bin/lem-renew >/dev/null 2>&1
  restart_nginx 2>&1
  wait_healthz
}
c_fresh_fail() {
  local a rc=0
  a="$(serial "$N.20" app.lem.test)"
  [ -n "$a" ] || return 1
  # lego cannot reach the CA: it fails.
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "$CA_FAIL"
  if cp_x "$RENEW" --fresh; then echo "lem-renew --fresh exited 0 though lego failed"; rc=1; fi
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "$CA_GOOD"
  still_served "$a" || rc=1
  return "$rc"
}
p_fresh_fail() { bin_plant lem-renew "the trap's restore" && RENEW="$PLANT_BIN/lem-renew"; }
# Planted and restored only: r_fresh puts back the real lem-renew, the CA,
# the certificate in place and nginx serving it.
PLANT_NO_BEFORE=1 plant "renewal: a failed --fresh loses nothing" "lego fails: exit != 0, the certificate back, served" "lem-renew --fresh without the restore" p_fresh_fail r_fresh c_fresh_fail
# A certificates.replaced/ left by an earlier --fresh that never restored
# (killed outright), certificates/ without the certificate: a second --fresh
# whose lego fails must leave the certificate in place, never delete it.
c_fresh_leftover() {
  local a rc=0
  a="$(serial "$N.20" app.lem.test)"
  [ -n "$a" ] || return 1
  lego_sh 'cd /data && mkdir -p -m 0700 certificates.replaced && mv -f certificates/cp.* certificates.replaced/' || return 1
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "$CA_FAIL"
  if cp_x "$RENEW" --fresh; then echo "lem-renew --fresh exited 0 though lego failed"; rc=1; fi
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "$CA_GOOD"
  still_served "$a" || rc=1
  return "$rc"
}
p_fresh_leftover() { bin_plant lem-renew 'a leftover first' && RENEW="$PLANT_BIN/lem-renew"; }
PLANT_NO_BEFORE=1 plant "renewal: --fresh after a stranded one" "certificates.replaced/ left, lego fails: cert in place" "lem-renew --fresh without putting the leftover back" p_fresh_leftover r_fresh c_fresh_leftover
# A --fresh killed mid-lego (an SSH hang-up, Ctrl-C, systemd's stop): the
# CA is a listener that never answers ($CP-hang), and the run's process
# group gets SIGTERM while lego waits on it; the trap must put the
# certificate back.
c_fresh_killed() {
  local a rc=0 pid st i
  a="$(serial "$N.20" app.lem.test)"
  [ -n "$a" ] || return 1
  docker rm -f "$CP-hang" >/dev/null 2>&1
  docker run --detach --name "$CP-hang" --network "${WORLD}_world" --ip "$N.97" --read-only --cap-drop ALL \
    --security-opt no-new-privileges --label "com.docker.compose.project=$CP" --label "$LEM_LABEL=bundle" \
    "$(image_of tools)" sh -c 'while :; do nc -l -p 14000 >/dev/null 2>&1; done' >/dev/null || return 1
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "https://$N.97:14000/dir"
  set -m
  : >"$STAGE/renew-killed.log"
  cp_x "$RENEW" --fresh >"$STAGE/renew-killed.log" 2>&1 &
  pid=$!
  set +m
  for i in $(seq 1 120); do
    docker ps --filter "label=com.docker.compose.project=$CP" --filter "label=com.docker.compose.service=lego" \
      --format '{{.Command}}' | grep -q 'lego run' && break
    sleep 0.5
  done
  echo "lego in flight after $i polls"
  sleep 2
  kill -TERM -- "-$pid" 2>/dev/null
  st=0
  wait "$pid" || st=$?
  # Until every process of the run's group has ended (the trap's restore included).
  for i in $(seq 1 120); do kill -0 -- "-$pid" 2>/dev/null || break; sleep 0.5; done
  [ "$st" = 143 ] || { echo "the run was not ended by the SIGTERM (exit $st)"; rc=1; }
  cat "$STAGE/renew-killed.log"
  grep -q "moved aside" "$STAGE/renew-killed.log" || { echo "the run was killed before it moved the certificate aside"; rc=1; }
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "$CA_GOOD"
  docker rm -f "$CP-hang" >/dev/null 2>&1
  still_served "$a" || rc=1
  return "$rc"
}
p_fresh_killed() { bin_plant lem-renew 'trap fresh_on_exit EXIT' && RENEW="$PLANT_BIN/lem-renew"; }
PLANT_NO_BEFORE=1 plant "renewal: a --fresh killed mid-lego" "SIGTERM while lego waits: cert in place" "lem-renew --fresh without its EXIT trap" p_fresh_killed r_fresh c_fresh_killed
# The trap's own restore failing (docker compose itself failing, here an
# extra compose file broken while lego waits): the trap must still check,
# say "NOT back ... by hand", and exit non-zero; the certificate stays in
# certificates.replaced/ for the next --fresh.
c_fresh_restore_fails() {
  local rc=0 pid st i log="$STAGE/renew-restore-fails.log"
  printf 'services: {}\n' >"$STAGE/compose-extra.yaml"
  docker rm -f "$CP-hang" >/dev/null 2>&1
  docker run --detach --name "$CP-hang" --network "${WORLD}_world" --ip "$N.97" --read-only --cap-drop ALL \
    --security-opt no-new-privileges --label "com.docker.compose.project=$CP" --label "$LEM_LABEL=bundle" \
    "$(image_of tools)" sh -c 'while :; do nc -l -p 14000 >/dev/null 2>&1; done' >/dev/null || return 1
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "https://$N.97:14000/dir"
  : >"$log"
  set -m
  cp_x env LEM_COMPOSE_OVERRIDES="$REPO_ROOT/deploy/test/cp.yaml $STAGE/compose-extra.yaml" "$RENEW" --fresh >"$log" 2>&1 &
  pid=$!
  set +m
  for i in $(seq 1 120); do
    docker ps --filter "label=com.docker.compose.project=$CP" --filter "label=com.docker.compose.service=lego" \
      --format '{{.Command}}' | grep -q 'lego run' && break
    sleep 0.5
  done
  sleep 2
  printf 'services: [\n' >"$STAGE/compose-extra.yaml" # every docker compose call fails from now on
  kill -TERM -- "-$pid" 2>/dev/null
  st=0
  wait "$pid" || st=$?
  for i in $(seq 1 120); do kill -0 -- "-$pid" 2>/dev/null || break; sleep 0.5; done
  cat "$log"
  [ "$st" != 0 ] || { echo "lem-renew --fresh exited 0 with its restore failing"; rc=1; }
  grep -q "the previous certificate is NOT back: move cp\.\* from lego's certificates.replaced/" "$log" ||
    { echo "the trap ended before its check and message"; rc=1; }
  printf 'services: {}\n' >"$STAGE/compose-extra.yaml"
  setenv "$STAGE/cp.env" LEM_ACME_SERVER "$CA_GOOD"
  docker rm -f "$CP-hang" >/dev/null 2>&1
  # The certificate waits in certificates.replaced/ (the next --fresh would
  # put it back); put it back here, so that what follows has one.
  lego_sh 'test -e /data/certificates.replaced/cp.crt' || { echo "certificates.replaced/ lost the certificate"; rc=1; }
  lego_sh 'cd /data && if [ ! -e certificates/cp.crt ] && [ -e certificates.replaced/cp.crt ]; then mv -f certificates.replaced/cp.* certificates/; fi; rm -rf certificates.replaced' >/dev/null 2>&1
  cert_present || { echo "no certificate after putting it back"; rc=1; }
  return "$rc"
}
p_fresh_restore_fails() { bin_plant lem-renew '  set +e' && RENEW="$PLANT_BIN/lem-renew"; }
PLANT_NO_BEFORE=1 plant "renewal: --fresh's restore failing" "compose fails in the trap: NOT back message, exit != 0" "lem-renew's trap without set +e" p_fresh_restore_fails r_fresh c_fresh_restore_fails

# ---- the frames' domain: the rollback and the move (docs/operations/frame-domain.md) -----------
# The world's frames are on lemhost.test, another zone, its _acme-challenge
# a CNAME into lem.test (LEM_ORIGIN_ACME_CNAME). The runbook's rollback
# (u.lem.test, same-site, no CNAME), then its move again, each as the
# operator does it: lem.env, the key's policy re-rendered and attached,
# lem-up (which refuses: the certificate does not name the new suffix),
# lem-renew --move, lem-up. The certificate names exactly the configured
# names each time: never the suffix left behind, whose challenge name the
# policy no longer lists (LEGO_FORCE_CERT_DOMAINS; without it lego renews for
# the union of the old and the new names). Between the edit of lem.env and
# lem-up: lem-renew as the timer runs it
# issues nothing, and lem-renew --move reloads nothing, so nginx serves the
# certificate for the names it serves until lem-up.
MOVE_OVERRIDES=""
RENEW=deploy/bin/lem-renew
MOVE_SELFCHECK=deploy/bin/lem-selfcheck
frames_sans() { # the SANs nginx serves for a label under $1, one per line
  tb sh -c "openssl s_client -connect $N.20:443 -servername aaaaaaaaaaaaaaaaaaaaa.$1 </dev/null 2>/dev/null |
    openssl x509 -noout -ext subjectAltName" | grep -o 'DNS:[^, ]*' | sort
}
frames_to() { # SUFFIX CNAME [refusal]: lem.env, the policy, (lem-up and the timer's lem-renew refusing,) lem-renew --move, lem-up; the certificate checked
  local suffix="$1" cname="$2" out got want old oldsans
  old="$(sed -n 's/^LEM_ORIGIN_SUFFIX=//p' "$STAGE/cp.env")"
  oldsans="$(printf 'DNS:*.%s\nDNS:app.lem.test\n' "$old" | sort)"
  setenv "$STAGE/cp.env" LEM_ORIGIN_SUFFIX "$suffix"
  setenv "$STAGE/cp.env" LEM_ORIGIN_ACME_CNAME "$cname"
  cp_x deploy/bin/lem-render iam-policy >"$STAGE/world-fakeaws/route53-acme-policy.json" || return 1
  # The new policy attached (policy_restore's steps: that helper is part 1's).
  seed "$WORLD" fakeaws-etc "$STAGE/world-fakeaws" 0:0 0755 0644
  "${WORLDC[@]}" restart fakeaws >/dev/null
  fakeaws_ready || return 1
  if [ -n "${3:-}" ]; then
    if out="$(cp_x deploy/bin/lem-up 2>&1)"; then echo "lem-up went on with a certificate that does not name *.$suffix"; return 1; fi
    grep -q "does not cover aaaaaaaaaaaaaaaaaaaaa.$suffix" <<<"$out" || { echo "lem-up's refusal: $out"; return 1; }
    grep -q "\"origin_suffix\": \"$suffix\"" "$STAGE/cp-etc/control/control.json" &&
      { echo "lem-up rendered control.json before refusing"; return 1; }
    # The timer's lem-renew (no --move): lego not run.
    if out="$(cp_x env LEM_COMPOSE_OVERRIDES="$REPO_ROOT/deploy/test/cp.yaml $MOVE_OVERRIDES" "$RENEW" 2>&1)"; then
      echo "lem-renew (the timer's) went on while nginx serves *.$old and lem.env names *.$suffix"; return 1
    fi
    grep -q "lem.env changed since lem-up" <<<"$out" || { echo "the timer's lem-renew: $(tail -n 1 <<<"$out")"; return 1; }
    # lem-selfcheck names the mismatch (status: the warnings, no signal).
    out="$(cp_x "$MOVE_SELFCHECK" status 2>&1)"
    grep -qF "nginx serves app.lem.test and *.$old, lem.env names app.lem.test and *.$suffix" <<<"$out" ||
      { echo "lem-selfcheck mid-move: $(grep warnings <<<"$out")"; return 1; }
  fi
  cp_x env LEM_COMPOSE_OVERRIDES="$REPO_ROOT/deploy/test/cp.yaml $MOVE_OVERRIDES" "$RENEW" --move >>"$OUT/renew-move.log" 2>&1 ||
    { echo "lem-renew --move for *.$suffix failed (renew-move.log)"; return 1; }
  if [ -n "${3:-}" ]; then
    # Not reloaded: nginx still serves the certificate for *.$old, watched
    # for 2 s (a reload, had lem-renew sent one, takes nginx a moment).
    local i
    for i in $(seq 1 8); do
      got="$(frames_sans "$old")"
      [ "$got" = "$oldsans" ] || { echo "after lem-renew --move, before lem-up, nginx serves $(tr '\n' ' ' <<<"$got"), want $(tr '\n' ' ' <<<"$oldsans")"; return 1; }
      sleep 0.25
    done
  fi
  cp_x deploy/bin/lem-up >>"$OUT/up-move.log" 2>&1 || { echo "lem-up after lem-renew failed (up-move.log)"; return 1; }
  wait_healthz || return 1
  grep -q "\"origin_suffix\": \"$suffix\"" "$STAGE/cp-etc/control/control.json" || { echo "control.json: not $suffix"; return 1; }
  got="$(frames_sans "$suffix")"
  want="$(printf 'DNS:*.%s\nDNS:app.lem.test\n' "$suffix" | sort)"
  [ "$got" = "$want" ] || { echo "the certificate names $(tr '\n' ' ' <<<"$got"), want $(tr '\n' ' ' <<<"$want")"; return 1; }
  # After lem-up, no mismatch left to warn about.
  out="$(cp_x "$MOVE_SELFCHECK" status 2>&1)"
  ! grep -q "nginx serves" <<<"$out" || { echo "lem-selfcheck after lem-up: $(grep warnings <<<"$out")"; return 1; }
}
c_move() {
  frames_to u.lem.test "" refusal || { echo "the rollback to u.lem.test"; return 1; }
  frames_to lemhost.test lemhost-test.acme.lem.test refusal || { echo "the move to lemhost.test"; return 1; }
}
p_move() {
  printf 'services:\n  lego:\n    environment:\n      LEGO_FORCE_CERT_DOMAINS: "false"\n' >"$STAGE/plant/lego-merge.yaml"
  MOVE_OVERRIDES="$STAGE/plant/lego-merge.yaml"
}
r_move() { # the world's layout back, whatever the plant left
  MOVE_OVERRIDES=""
  RENEW=deploy/bin/lem-renew
  MOVE_SELFCHECK=deploy/bin/lem-selfcheck
  frames_to lemhost.test lemhost-test.acme.lem.test
}
p_move_selfcheck() { bin_plant lem-selfcheck 'finish with lem-renew --move and lem-up' && MOVE_SELFCHECK="$PLANT_BIN/lem-selfcheck"; }
p_move_timer() { bin_plant lem-renew 'lego not run, nothing reloaded' && RENEW="$PLANT_BIN/lem-renew"; }
p_move_reload() { bin_plant lem-renew '|| reload=' && RENEW="$PLANT_BIN/lem-renew"; }
say "the frames' domain: rollback and move"
mkdir -p "$STAGE/plant"
plant "the frames' domain moves, and back" "rollback then move: lem-up refuses, lem-renew --move, the certificate names exactly the new names" \
  "lego renews for the union of the names (LEGO_FORCE_CERT_DOMAINS false)" p_move r_move c_move
# Each of these restores (r_move: the real scripts, the world's layout back)
# puts back the same state, so their restored check, the same rollback and
# move, runs once after the three (PLANT_HOLD=check).
PLANT_NO_BEFORE=1 PLANT_HOLD=check plant "mid-move: the timer's lem-renew" "lem.env edited, lem-up not run: lem-renew issues nothing" \
  "lem-renew issues for lem.env's names whatever nginx serves" p_move_timer r_move c_move
PLANT_NO_BEFORE=1 PLANT_HOLD=check plant "mid-move: no reload onto other names" "lem-renew --move: nginx keeps the certificate for its names until lem-up" \
  "lem-renew reloads nginx onto a certificate without its names" p_move_reload r_move c_move
PLANT_NO_BEFORE=1 PLANT_HOLD=check plant "mid-move: the self-check warns" "lem.env edited, lem-up not run: lem-selfcheck names both" \
  "lem-selfcheck without the names check" p_move_selfcheck r_move c_move
plants_restored :
# The suffix as the operator's own public suffix list entry
# (LEM_ORIGIN_SUFFIX_OWNED): control.json's origin_suffix_owned when yes,
# and nothing at all otherwise.
c_owned() {
  local on off
  setenv "$STAGE/cp.env" LEM_ORIGIN_SUFFIX_OWNED yes
  on="$(cp_x deploy/bin/lem-render control-json)" || return 1
  setenv "$STAGE/cp.env" LEM_ORIGIN_SUFFIX_OWNED ""
  off="$(cp_x deploy/bin/lem-render control-json)" || return 1
  grep -qx '  "origin_suffix_owned": true,' <<<"$on" || { echo "yes: no origin_suffix_owned line"; return 1; }
  ! grep -q origin_suffix_owned <<<"$off" || { echo "empty: origin_suffix_owned rendered"; return 1; }
}
if out="$(c_owned 2>&1)"; then row "origin suffix owned (lem.env)" "LEM_ORIGIN_SUFFIX_OWNED=yes renders origin_suffix_owned" "-" "pass"
else fail "LEM_ORIGIN_SUFFIX_OWNED: $out"; row "origin suffix owned (lem.env)" "LEM_ORIGIN_SUFFIX_OWNED=yes renders origin_suffix_owned" "-" "FAIL"; fi


# ---- the restore gate at boot (lem-gate-boot) ----------------------------
# A snapshot booted on another instance: a new instance id, then the boot's
# gate check, then Docker starting the containers by their restart
# policy: they must not start (their gate mount is gone) until lem-restore.
GATEBOOT=deploy/bin/lem-gate-boot
IDN=1
new_instance() { IDN=$((IDN + 1)); echo "i-bundle-$RUN-$IDN" >"$STAGE/cp-instance-id"; }
boot_gate() { # the boot: lem-gate.service, then Docker's restarts
  cp_x "$GATEBOOT" >/dev/null 2>&1
  "${CPC[@]}" restart --timeout 2 nginx control >/dev/null 2>&1 || true
  sleep 2
}
cp_down() {
  local s
  for s in nginx control; do [ "$(docker inspect --format '{{.State.Running}}' "$CP-$s-1" 2>/dev/null)" = true ] && return 1; done
  return 0
}
# gate_open: the gate opened on the current instance (what lem-restore's
# last step does), and the stack up.
gate_open() {
  cp_x bash -c '. deploy/bin/lem-common.sh && lem_load && lem_gate_reopen' || return 1
  "${CPC[@]}" up --detach nginx control >/dev/null 2>&1
  wait_healthz
}
c_gate() {
  # From a known state: the gate open on this instance, the stack up.
  gate_open >/dev/null 2>&1 || return 1
  new_instance
  boot_gate
  cp_down && [ ! -d "$STAGE/cp-gate" ] && [ -f "$STAGE/cp-etc/RESTORE-IN-PROGRESS" ]
}
r_gate() { GATEBOOT=deploy/bin/lem-gate-boot; }
p_gate() { bin_plant lem-gate-boot 'rm -rf "\$LEM_GATE"' && GATEBOOT="$PLANT_BIN/lem-gate-boot"; }
say "the restore gate at boot"
plant "restore gate closes on a new instance" "new id, boot: nginx and lem-control stay down" "lem-gate-boot never removes the gate" p_gate r_gate c_gate
# The same instance, booted again: the gate stays open and the stack runs.
gate_open >/dev/null 2>&1
boot_gate
if [ -d "$STAGE/cp-gate" ] && ! cp_down; then row "restore gate: the same instance" "a boot on the same id: nginx and lem-control up" "-" "pass"
else fail "lem-gate-boot closed the gate on its own instance"; row "restore gate: the same instance" "a boot on the same id: nginx and lem-control up" "-" "FAIL"; fi
gate_open >/dev/null 2>&1 || fail "the stack did not come back after the gate checks"

# ---- a false closure, undone by lem-gate-boot --same-instance -------------
# The metadata service is $STAGE/imds-curl, curl's stand-in: a token for the
# PUT, then $STAGE/imds-id (absent: no answer) for that token only.
SAMEINST=deploy/bin/lem-gate-boot
imds() { if [ -n "$1" ]; then echo "$1" >"$STAGE/imds-id"; else rm -f "$STAGE/imds-id"; fi; }
same_instance() { cp_x env LEM_IMDS_CURL="$STAGE/imds-curl" "$SAMEINST" --same-instance; }
c_false_closure() {
  local id
  gate_open >/dev/null 2>&1 || return 1
  id="$(cat "$STAGE/cp-etc/instance-id")"
  # A normal boot whose cloud-init data is gone: the gate closes (fail closed) ...
  rm -f "$STAGE/cp-instance-id"
  boot_gate
  cp_down && [ ! -d "$STAGE/cp-gate" ] || { echo "the gate stayed open without cloud-init's id"; return 1; }
  # ... and the metadata service names the recorded instance: reopened.
  imds "$id"
  same_instance || { echo "--same-instance refused the recorded instance"; return 1; }
  echo "$id" >"$STAGE/cp-instance-id"
  [ -d "$STAGE/cp-gate" ] && [ ! -f "$STAGE/cp-etc/RESTORE-IN-PROGRESS" ] || return 1
  "${CPC[@]}" up --detach nginx control >/dev/null 2>&1
  wait_healthz && ! cp_down
}
c_same_refuses() {
  gate_open >/dev/null 2>&1 || return 1
  # A disk from a snapshot on a new instance: cloud-init and the metadata
  # service both name the new id; --same-instance must refuse, as with no
  # answer at all.
  new_instance
  boot_gate
  imds "i-bundle-$RUN-$IDN"
  if same_instance; then echo "--same-instance reopened the gate on instance i-bundle-$RUN-$IDN"; return 1; fi
  imds ""
  if same_instance; then echo "--same-instance reopened the gate without an answer from the metadata service"; return 1; fi
  "${CPC[@]}" restart --timeout 2 nginx control >/dev/null 2>&1 || true
  sleep 2
  cp_down && [ ! -d "$STAGE/cp-gate" ]
}
r_same() { SAMEINST=deploy/bin/lem-gate-boot; }
p_same() { bin_plant lem-gate-boot 'refuse "this is instance' && SAMEINST="$PLANT_BIN/lem-gate-boot"; }
cat >"$STAGE/imds-curl" <<EOF
#!/bin/sh
case "\$*" in
  *"-X PUT"*/api/token*) echo tok-bundle ;;
  *"X-aws-ec2-metadata-token: tok-bundle"*/meta-data/instance-id*) cat "$STAGE/imds-id" 2>/dev/null || exit 22 ;;
  *) exit 22 ;;
esac
EOF
chmod 0755 "$STAGE/imds-curl"
if c_false_closure >>"$PLOG" 2>&1; then
  row "restore gate: a false closure" "no cloud-init id: closed; --same-instance reopens" "-" "pass"
else
  fail "a false closure was not undone by lem-gate-boot --same-instance"
  row "restore gate: a false closure" "no cloud-init id: closed; --same-instance reopens" "-" "FAIL"
fi
plant "--same-instance skips no restore" "a new instance: --same-instance refused" "the metadata id never compared" p_same r_same c_same_refuses
gate_open >/dev/null 2>&1 || fail "the stack did not come back after the --same-instance checks"

lane_join t2

# ---- a self-check that cannot run pages (OnFailure=, lem-signal-failure) ---------------------------
SIGNAL=deploy/bin/lem-signal-failure
clear_both() {
  setenv "$STAGE/cp.env" LEM_DISK_WARN_PCT 100
  setenv "$STAGE/turn.env" LEM_DISK_WARN_PCT 100
  cp_x deploy/bin/lem-selfcheck >/dev/null 2>&1
  turn_x deploy/bin/lem-selfcheck >/dev/null 2>&1
  for i in $(seq 1 80); do port_open "$N.31:9201" && return 0; sleep 0.25; done
  return 1
}
c_failsignal() {
  clear_both || return 1
  setenv "$STAGE/cp.env" LEM_DISK_WARN_PCT broken
  setenv "$STAGE/turn.env" LEM_DISK_WARN_PCT broken
  if cp_x deploy/bin/lem-selfcheck >/dev/null 2>&1; then return 1; fi
  LEM_PROJECTS="$CP $TURN" LEM_NO_SYSLOG=1 "$SIGNAL" >/dev/null 2>&1
  local r=0
  check_probe failsignal '^TestBundleHealthz$' TestBundleHealthz LEM_E2E_HEALTHZ=503 || r=1
  port_open "$N.31:9201" && r=1
  return "$r"
}
r_failsignal() { SIGNAL=deploy/bin/lem-signal-failure; clear_both; }
p_failsignal() { bin_plant lem-signal-failure 'docker ' && SIGNAL="$PLANT_BIN/lem-signal-failure"; }
say "a failing self-check raises the warning signal"
# Planted and restored only: r_failsignal puts back the real script and
# clears both hosts' warnings.
PLANT_NO_BEFORE=1 plant "a failing self-check pages" "/healthz 503 and :9201 closed" "lem-signal-failure does nothing" p_failsignal r_failsignal c_failsignal
r_failsignal >/dev/null 2>&1 || fail "the warning signal did not clear"

# ---- backup and restore ------------------------------------------------------------------
KID_SNAP=""
kid_now() { "${CPC[@]}" logs --no-log-prefix control 2>/dev/null | grep -o '"kid":"[^"]*"' | tail -1; }
# snapshot: what a Lightsail snapshot holds of the CP's data (the database,
# its WAL and the permit key), taken with lem-control frozen, as a crash
# would leave it; and lem-backup's tar, the self-hoster's copy.
snapshot() {
  KID_SNAP="$(kid_now)"
  echo "snapshot: active key $KID_SNAP"
  "${CPC[@]}" pause control
  docker run --rm --network none --label "$LEM_LABEL=bundle" -v "$(vol "$CP" control-data):/d:ro" "$DEBIAN_IMAGE" \
    tar -C /d -cpf - . >"$STAGE/snapshot.tar"
  "${CPC[@]}" unpause control
  tar -tvf "$STAGE/snapshot.tar"
  rm -f "$STAGE/backup.tar"
  cp_x deploy/bin/lem-backup "$STAGE/backup.tar"
}
say "backup and restore: the state before the snapshot, the snapshot, the changes after it"
probe prep -- -test.run '^TestBundleBeforeSnapshot$' || fail "the snapshot preparation (probe-prep.log)"
[ -s "$STAGE/snapshot.tar" ] || { fail "no snapshot was taken"; exit 1; }
echo "snapshot kid: $KID_SNAP" >>"$OUT/snapshot.log"
MACHINE_B="$("${WORLDC[@]}" exec -T fakeaws cat /logs/bundle-world.json | sed -n 's/.*"b":"\(m_[0-9A-Z]*\)".*/\1/p')"
[[ "$MACHINE_B" =~ ^m_[0-9A-Z]{26}$ ]] || { fail "machine b's id"; exit 1; }
if [ "$(tar -tf "$STAGE/backup.tar" | grep -c permit-signing.key || true)" != 0 ]; then fail "lem-backup copied the permit-signing key"
  row "backups hold no permit key" "tar -t of lem-backup's file" "-" "FAIL"; else row "backups hold no permit key" "tar -t of lem-backup's file" "-" "pass"; fi

# restore HOW SCRIPT ARGS...: the CP instance lost and restored.
#   hosted:    a new instance from the snapshot (its data directory as the
#              snapshot left it), booted with the restore gate removed;
#   selfhost:  an empty data directory, and lem-restore --from the backup.
restore() {
  local how="$1" script="$2" since
  shift 2
  "${CPC[@]}" stop control >/dev/null
  if [ "$how" = hosted ]; then
    # A new instance from the snapshot: its id differs, and the boot's
    # gate check keeps nginx and lem-control down until lem-restore.
    new_instance
    boot_gate
    cp_down || { echo "restore: nginx or lem-control started before lem-restore"; return 1; }
  else
    rm -rf "$STAGE/cp-gate"
  fi
  if [ "$how" = hosted ]; then
    in_vol "$CP" control-data 'find /d -mindepth 1 -delete && tar -xpf - -C /d' <"$STAGE/snapshot.tar"
  else
    in_vol "$CP" control-data 'find /d -mindepth 1 -delete'
  fi
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  cp_x "$script" --yes "$@" >"$OUT/restore-$RESTORE_NAME.log" 2>&1 || { cat "$OUT/restore-$RESTORE_NAME.log"; return 1; }
  wait_healthz
  # The kid lem-control logged since the restore began, waited for (it logs
  # its key as it starts, about when /healthz first answers).
  local i
  for i in $(seq 1 60); do
    KID_RESTORED="$("${CPC[@]}" logs --no-log-prefix --since "$since" control 2>/dev/null | grep -o '"kid":"[^"]*"' | tail -1 || true)"
    [ -z "$KID_RESTORED" ] || break
    sleep 0.25
  done
  echo "restore $RESTORE_NAME: kid $KID_RESTORED (snapshot $KID_SNAP)"
}
restored_check() { # NAME SUBTEST: one of TestBundleRestored's subtests
  [ "$(verdict "restored-$1" "TestBundleRestored/$2")" = pass ]
}
# run_restored NAME [SUBTEST]: TestBundleRestored, whole or one subtest.
run_restored() { probe "restored-$1" -- -test.run "^TestBundleRestored\$${2:+/^$2\$}" >/dev/null 2>&1 || true; }

say "restore (hosted: from the snapshot)"
RESTORE_NAME=hosted
if restore hosted deploy/bin/lem-restore --revoke-machine "$MACHINE_B" >>"$OUT/restore.log" 2>&1; then
  run_restored hosted
  for s in sessions data removed-machine epochs allowlist; do
    row "restore: $s" "TestBundleRestored/$s (hosted)" "-" "$(verdict restored-hosted "TestBundleRestored/$s")"
    [ "$(verdict restored-hosted "TestBundleRestored/$s")" = pass ] || fail "restore (hosted): $s"
  done
  if [ -n "$KID_RESTORED" ] && [ "$KID_RESTORED" != "$KID_SNAP" ]; then row "restore: a fresh permit key" "the CP's kid after the restore" "-" "pass"
  else fail "restore: the permit key ($KID_RESTORED, snapshot $KID_SNAP)"; row "restore: a fresh permit key" "the CP's kid after the restore" "-" "FAIL"; fi
else fail "the hosted restore (restore.log)"; fi
cp_x deploy/bin/lem-admin check >>"$OUT/restore.log" 2>&1 && row "restore: integrity_check" "lem-admin check" "-" "pass" || {
  fail "integrity_check"; row "restore: integrity_check" "lem-admin check" "-" "FAIL"; }

say "restore (self-hosted: lem-backup's tar)"
RESTORE_NAME=selfhost
if restore selfhost deploy/bin/lem-restore --from "$STAGE/backup.tar" --revoke-machine "$MACHINE_B" >>"$OUT/restore.log" 2>&1; then
  run_restored selfhost
  for s in sessions data removed-machine epochs allowlist; do
    row "restore --from a backup: $s" "TestBundleRestored/$s (self-host)" "-" "$(verdict restored-selfhost "TestBundleRestored/$s")"
    [ "$(verdict restored-selfhost "TestBundleRestored/$s")" = pass ] || fail "restore (self-host): $s"
  done
else fail "the self-host restore (restore.log)"; fi

# The restore's steps, each planted out: the hosted restore again, with a
# copy of lem-restore lacking the step, must fail that step's check; the
# real one passes it again. After these restores only that step's subtest
# runs (the whole of TestBundleRestored ran after each restore above), and
# no probe for the permit key, which the CP's log shows.
rp_name=""
rplant() { # NAME SUBTEST pattern-or-empty
  RESTORE_NAME="plant-$1"
  local script=deploy/bin/lem-restore args=(--revoke-machine "$MACHINE_B")
  if [ "$1" = revoke-machine ]; then args=(); elif [ -n "$3" ]; then bin_plant lem-restore "$3" && script="$PLANT_BIN/lem-restore"; fi
  restore hosted "$script" "${args[@]+"${args[@]}"}" >>"$OUT/restore.log" 2>&1 || return 0
  [ "$2" = kid ] || run_restored "plant-$1" "$2"
}
rrestore() { # NAME SUBTEST
  RESTORE_NAME="again-$1"
  restore hosted deploy/bin/lem-restore --revoke-machine "$MACHINE_B" >>"$OUT/restore.log" 2>&1 || return 0
  [ "$2" = kid ] || run_restored "again-$1" "$2"
}
restore_plant() { # control check-subtest name pattern
  local during after
  if [ -n "${BUNDLE_SKIP_PLANTS:-}" ]; then return; fi
  rplant "$3" "$2" "$4"
  if [ "$2" = kid ]; then [ -n "$KID_RESTORED" ] && [ "$KID_RESTORED" != "$KID_SNAP" ] && during=pass || during=FAIL
  else restored_check "plant-$3" "$2" && during=pass || during=FAIL; fi
  rrestore "$3" "$2"
  if [ "$2" = kid ]; then [ -n "$KID_RESTORED" ] && [ "$KID_RESTORED" != "$KID_SNAP" ] && after=pass || after=FAIL
  else restored_check "again-$3" "$2" && after=pass || after=FAIL; fi
  if [ "$during" = FAIL ] && [ "$after" = pass ]; then row "$1" "TestBundleRestored/$2" "lem-restore without $3" "ok (planted $during, restored $after)"
  else fail "$1: planted $during, restored $after"; row "$1" "TestBundleRestored/$2" "lem-restore without $3" "WRONG (planted $during, restored $after)"; fi
}
say "plants: the restore's steps"
restore_plant "restore: every session revoked" sessions revoke-sessions 'admin revoke-sessions --all'
restore_plant "restore: epochs raised by 1000" epochs raise-epochs 'admin raise-epochs --by 1000'
restore_plant "restore: known removals re-applied" removed-machine revoke-machine ''
restore_plant "restore: a fresh permit key" kid new-permit-key 'admin new-permit-key'

fi # half 2

say "done"
[ "$rc" = 0 ] && say "bundle test: every check passed" || say "bundle test: FAILED (see $RESULTS and $OUT)"
