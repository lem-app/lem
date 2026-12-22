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
PB_ID=https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main
mkdir -p "$PB/bin" "$PB/w/deploy/bin" "$PB/w/scripts"
cp -r scripts/lib "$PB/w/scripts/"
printf '#!/bin/sh\necho build >>"$PB/calls"\n' >"$PB/w/deploy/bin/lem-build-image"
cat >"$PB/bin/docker" <<'EOF'
#!/usr/bin/env bash
case "$1 ${2:-}" in
  "buildx imagetools")
    [ ! -e "$PB/down" ] || { echo "ERROR: 503 Service Unavailable" >&2; exit 1; }
    d="$(cat "$PB/tag" 2>/dev/null)" || { echo "ERROR: $4: not found" >&2; exit 1; }
    echo "{\"digest\":\"$d\"}" ;;
  "push "*)
    echo push >>"$PB/calls"
    d="sha256:$(printf '2%.0s' {1..64})"
    echo "$d" >"$PB/tag"
    echo "main: digest: $d size: 1234" ;;
  *) exit 1 ;;
esac
EOF
# A signature is "IMAGE@DIGEST IDENTITY COMMIT", a line of $PB/signatures.
cat >"$PB/bin/cosign" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = sign ]; then
  echo "sign ${!#}" >>"$PB/calls"
  echo "${!#} $PB_ID $SHA" >>"$PB/signatures"
  exit
fi
id= sha=
for ((i = 2; i < $#; i++)); do
  n=$((i + 1))
  case "${!i}" in --certificate-identity) id="${!n}" ;; --certificate-github-workflow-sha) sha="${!n}" ;; esac
done
[ -n "$id" ] && [ -n "$sha" ] && grep -qxF -- "${!#} $id $sha" "$PB/signatures"
EOF
chmod +x "$PB/bin/docker" "$PB/bin/cosign" "$PB/w/deploy/bin/lem-build-image"
export PB PB_ID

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
pb_registry() { # DIGEST|- [SIGNER [COMMIT]]
  rm -f "$PB/tag" "$PB/down"; : >"$PB/signatures"
  [ "$1" = - ] || echo "$1" >"$PB/tag"
  [ -z "${2:-}" ] || echo "${PB_TAG%:*}@$1 $2 ${3:-$PB_SHA}" >>"$PB/signatures"
}
PB_OLD="sha256:$(printf '1%.0s' {1..64})"
PB_NEW="sha256:$(printf '2%.0s' {1..64})"
PB_WF="$REPO/.github/workflows/publish-main.yml"
pb_did() { [ "$(paste -sd' ' "$PB/calls")" = "$1" ]; }
pb_made="build push sign ${PB_TAG%:*}@$PB_NEW"
pb_case() { pb_run "${PB_FROM:-$PB_WF}" && pb_did "$1"; } # what it did

pb_registry -
check "publish main: with no image yet it builds, pushes and signs" pb_case "$pb_made"
check "publish main: ... and run again it has nothing to do" pb_case ""
pb_unsigned() { pb_registry "$PB_OLD"; pb_case "$pb_made"; }
check "publish main: an image pushed and not signed is made again and signed, by the digest just pushed" pb_unsigned
pb_registry "$PB_OLD" https://github.com/lem-app/lem/.github/workflows/go.yml@refs/heads/main
check "publish main: ... so is one another workflow signed" pb_case "$pb_made"
pb_registry "$PB_OLD" "$PB_ID" "${PB_SHA/1/2}"
check "publish main: ... and one signed for another commit" pb_case "$pb_made"
pb_registry "$PB_OLD" "$PB_ID"
check "publish main: an image it signed is left as it is" pb_case ""
pb_registry - && touch "$PB/down"
check "publish main: a registry that does not answer fails the job, and nothing is built" eval '! pb_run "$PB_WF" && pb_did ""'
sed 's/^          elif "$COSIGN" verify .*; then$/          elif true; then/' "$PB_WF" >"$PB/planted.yml"
pb_planted() { ! cmp -s "$PB_WF" "$PB/planted.yml" && pb_registry "$PB_OLD" && PB_FROM="$PB/planted.yml" pb_case ""; }
check "publish main guard: with any image taken as published, one not signed would stay so" pb_planted
