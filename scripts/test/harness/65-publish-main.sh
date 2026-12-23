#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.
# needs: 12-
#
# publish-main.yml's publish job, run again after an attempt that ended half
# way: its own steps, on a registry and a cosign that are files.

PB="$(mktemp -d /tmp/ht-pb.XXXXXX)"
PB_SHA=1234567890123456789012345678901234567890
PB_TAG="ghcr.io/lem-app/lem-control:main-$PB_SHA"
PB_SIGNER="https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main https://token.actions.githubusercontent.com lem-app/lem refs/heads/main $PB_SHA push"
mkdir -p "$PB/bin" "$PB/w/deploy/bin" "$PB/w/scripts"
cp -r scripts/lib "$PB/w/scripts/"
printf '#!/bin/sh\necho build >>"$PB/calls"\n' >"$PB/w/deploy/bin/lem-build-image"
# What does not work is a line each of $PB/faults.
cat >"$PB/bin/docker" <<'EOF'
#!/usr/bin/env bash
fault() { grep -qx "$1" "$PB/faults"; }
no() { echo "ERROR: $1" >&2; exit 1; }
case "$1 ${2:-}" in
  "buildx imagetools")
    ! fault down || no "503 Service Unavailable"
    case "$4" in
      # A signature is kept under the image's digest, as a tag.
      *:sha256-*.sig) fault old-style || no "$4: not found" ;;
      *:sha256-*)
        ! fault tags-down || no "503 Service Unavailable"
        d="${4##*:}"
        grep -q "@${d/-/:} " "$PB/signatures" || no "$4: not found" ;;
      *)
        [ -s "$PB/tag" ] || no "$4: not found"
        echo "{\"digest\":\"$(cat "$PB/tag")\"}" ;;
    esac ;;
  "push "*)
    echo push >>"$PB/calls"
    d="sha256:$(printf '2%.0s' {1..64})"
    echo "$d" >"$PB/tag"
    ! fault moved || echo "sha256:$(printf '3%.0s' {1..64})" >"$PB/tag"
    echo "main: digest: $d size: 1234" ;;
  *) exit 1 ;;
esac
EOF
# A signature is "IMAGE@DIGEST IDENTITY ISSUER REPOSITORY REF COMMIT TRIGGER",
# a line of $PB/signatures. A constraint not given matches any. It ends as
# cosign v3.1.6 does: 10 for no signature, 1 for another's and for an outage.
cat >"$PB/bin/cosign" <<'EOF'
#!/usr/bin/env bash
fault() { grep -qx "$1" "$PB/faults"; }
if [ "$1" = sign ]; then
  echo "sign ${!#}" >>"$PB/calls"
  fault sign-lost || echo "${!#} $PB_SIGNER" >>"$PB/signatures"
  exit 0
fi
! fault sigstore-down || { echo "Error: getting trusted root: 503" >&2; exit 1; }
! fault signature-unread || exit 10
want=("${!#}" '[^ ]*' '[^ ]*' '[^ ]*' '[^ ]*' '[^ ]*' '[^ ]*')
for ((i = 2; i < $#; i++)); do
  n=$((i + 1))
  case "${!i}" in
    --certificate-identity) want[1]="${!n}" ;;
    --certificate-oidc-issuer) want[2]="${!n}" ;;
    --certificate-github-workflow-repository) want[3]="${!n}" ;;
    --certificate-github-workflow-ref) want[4]="${!n}" ;;
    --certificate-github-workflow-sha) want[5]="${!n}" ;;
    --certificate-github-workflow-trigger) want[6]="${!n}" ;;
  esac
done
grep -qF -- "${!#} " "$PB/signatures" || exit 10
grep -qx -- "${want[*]}" "$PB/signatures" || exit 1
EOF
chmod +x "$PB/bin/docker" "$PB/bin/cosign" "$PB/w/deploy/bin/lem-build-image"
export PB PB_SIGNER

# pb_steps WORKFLOW: the steps from the question on, each to a file of its own;
# one that waits for the answer begins with its condition.
pb_steps() {
  rm -rf "$PB/steps" && mkdir "$PB/steps"
  awk -v dir="$PB/steps" '
    /^  publish:$/ {job = 1; next}
    /^  [a-z]/ {job = 0}
    !job {next}
    /^      - / {run = 0; if (/Already published/) on = 1; f = sprintf("%s/%02d", dir, ++n)}
    !on {next}
    /^        if: / {print ($0 == "        if: steps.exists.outputs.skip == '\''false'\''" ? "grep -qx skip=false \"$GITHUB_OUTPUT\" || exit 0" : "exit 9") >f}
    run && /^          / {print substr($0, 11) >f; next}
    /^        run: \|$/ {run = 1; next}
    /^        run: / {s = substr($0, 14); if (s ~ /^'\''.*'\''$/) s = substr(s, 2, length(s) - 2); print s >f}' "$1"
  [ "$(ls "$PB/steps" | wc -l)" = 5 ]
}
pb_signer() { # WORKFLOW: the job's SIGNED_BY_THIS
  awk '/^      SIGNED_BY_THIS: >-$/ {on = 1; next} on && !/^        / {exit} on {$1 = $1; print}' "$1" | paste -sd' ' | sed "s/\${{ github.sha }}/$PB_SHA/"
}
pb_run() { # WORKFLOW: the job from there on; what it did is in $PB/calls
  local s
  : >"$PB/calls"; : >"$PB/output"; mkdir -p "$PB/tmp"
  pb_steps "$1" || return 1
  for s in "$PB/steps"/*; do
    (
      cd "$PB/w" && export PATH="$PB/bin:$PATH" COSIGN="$PB/bin/cosign" IMAGE="${PB_TAG%:*}" SHA="$PB_SHA" RUNNER_TEMP="$PB/tmp" \
        GITHUB_OUTPUT="$PB/output" GITHUB_STEP_SUMMARY="$PB/summary" SIGNED_BY_THIS="$(pb_signer "$1")" DIGEST="$(sed -n 's/^digest=//p' "$PB/output")" &&
        bash -e "$s"
    ) >"$PB/said" 2>&1 || return 1
  done
}
pb_registry() { # DIGEST|- SIGNER|- [FAULT...]
  if [ "$1" = - ]; then : >"$PB/tag"; else echo "$1" >"$PB/tag"; fi
  if [ "$2" = - ]; then : >"$PB/signatures"; else echo "${PB_TAG%:*}@$1 $2" >"$PB/signatures"; fi
  printf '%s\n' "${@:3}" >"$PB/faults"
}
PB_OLD="sha256:$(printf '1%.0s' {1..64})"
PB_NEW="sha256:$(printf '2%.0s' {1..64})"
PB_WF="$REPO/.github/workflows/publish-main.yml"
pb_did() { [ "$(paste -sd' ' "$PB/calls")" = "$1" ]; }
pb_made="build push sign ${PB_TAG%:*}@$PB_NEW"
pb_case() { pb_run "${PB_FROM:-$PB_WF}" && pb_did "$1"; } # what it did

pb_registry - -
check "publish main: with no image yet it builds, pushes and signs" pb_case "$pb_made"
check "publish main: ... and run again it has nothing to do" pb_case ""
pb_unsigned() { pb_registry "$PB_OLD" -; pb_case "$pb_made"; }
check "publish main: an image pushed and not signed is made again and signed, by the digest just pushed" pb_unsigned
pb_registry "$PB_OLD" "$PB_SIGNER"
check "publish main: an image it signed is left as it is" pb_case ""
pb_left() { # SIGNER|- [FAULT...]: the job is red, and the image untouched
  pb_registry "$PB_OLD" "$@"
  ! pb_run "${PB_FROM:-$PB_WF}" && pb_did "" && [ "$(cat "$PB/tag")" = "$PB_OLD" ]
}
check "publish main: with Sigstore not answering the job fails, and the signed image stays" pb_left "$PB_SIGNER" sigstore-down
check "publish main: ... so it does where cosign takes a signature it could not read for none" pb_left "$PB_SIGNER" signature-unread
check "publish main: ... and where the registry cannot say whether there is one" pb_left "$PB_SIGNER" signature-unread tags-down
check "publish main: ... or has one under cosign's older name" pb_left - old-style
pb_other() { pb_left "$(awk -v n="$1" '{$n = "x" $n} {print}' <<<"$PB_SIGNER")"; } # N: the Nth thing the signature says is another
PB_SAYS="identity oidc-issuer github-workflow-repository github-workflow-ref github-workflow-sha github-workflow-trigger"
n=0
for what in $PB_SAYS; do
  n=$((n + 1))
  check "publish main: an image signed with another $what fails the job, and is left as it is" pb_other "$n"
done
check "publish main: ... and the job says what to do about it" \
  grep -q '^::error::.*someone else signed it: find out who, delete that image from ghcr.io, then run this job again$' "$PB/said"
pb_red() { # WHAT-IT-DID FAULT: with no image yet, the job is red
  pb_registry - - "$2"
  ! pb_run "${PB_FROM:-$PB_WF}" && pb_did "$1"
}
check "publish main: a registry that does not answer fails the job, and nothing is built" pb_red "" down
check "publish main: a tag that names another digest than the one pushed fails the job, and nothing is signed" pb_red "build push" moved
check "publish main: a signature that is not there after signing fails the job" pb_red "$pb_made" sign-lost

# Without each of these its case turns.
pb_plant() { # NAME SED TEST...
  local PB_FROM="$PB/planted.yml"
  sed "$2" "$PB_WF" >"$PB_FROM"
  if cmp -s "$PB_WF" "$PB_FROM"; then bad "publish main guard: $1 (the plant changed nothing)"; return; fi
  check "publish main guard: $1 fails" not "${@:3}"
}
pb_plant "any image taken as published" 's/^          "$COSIGN" verify .* || rc=$?$/          :/' pb_unsigned
pb_plant "any answer but yes taken for unsigned" 's/^          elif \[ "$rc" = 10 \] .*; then$/          elif true; then/' pb_left "$PB_SIGNER" sigstore-down
pb_plant "cosign's word alone for unsigned" 's/^\(          elif \[ "$rc" = 10 \]\) .*; then$/\1; then/' pb_left "$PB_SIGNER" signature-unread
pb_plant "the older name not asked for" 's/ && absent "$IMAGE:${digest\/:\/-}.sig"//' pb_left - old-style
n=0
for what in $PB_SAYS; do
  n=$((n + 1))
  pb_plant "a signature not held to its $what" "/^        --certificate-$what /d" pb_other "$n"
done
pb_plant "the pushed digest not compared with the registry's" '/^          \[ "$(docker buildx imagetools inspect .* = "$digest" \]$/d' pb_red "build push" moved
pb_plant "no verification at the end" 's/^          "$COSIGN" verify $SIGNED_BY_THIS "$IMAGE@$DIGEST" .*/          true/' pb_red "$pb_made" sign-lost
