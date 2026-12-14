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
# Harness tests, section 29: the CI dependency images (scripts/lib/build.sh,
# lem_deps_*): the hash of their inputs, and a job's trust in them, against
# a fake registry (docker), cosign and curl.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 29. dependency images ----------------------------------------------------
D=/work/deps-fake
DB="$D/bin"
DRT="$D/runner-temp"
rm -rf "$D"
mkdir -p "$DB" "$DRT"
GOOD_ID=https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main
GH_ISS=https://token.actions.githubusercontent.com
REPO_DEPS=ghcr.io/lem-app/lem-ci-deps

# The registry: "<ref> <digest>" lines in $D/registry; pulls of what
# $D/pullable lists; pushes give the tag a new digest.
cat >"$DB/docker" <<'EOF'
#!/usr/bin/env bash
D=/work/deps-fake
echo "docker $*" >>"$D/calls"
case "$1 ${2:-}" in
  "buildx imagetools")
    d="$(awk -v r="$4" '$1 == r {print $2}' "$D/registry" | tail -1)"
    [ -n "$d" ] || { echo "ERROR: $4: not found" >&2; exit 1; }
    printf '{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"%s"}\n' "$d" ;;
  "pull -q") grep -qxF -- "$3" "$D/pullable" 2>/dev/null || exit 1 ;;
  "push -q")
    d="sha256:$(printf '%s' "$3$RANDOM" | sha256sum | cut -c1-64)"
    echo "$3 $d" >>"$D/registry" ;;
  "buildx bake") exit 1 ;;
  "compose "*) case "$*" in *"build --print"*) cat "$D/def" ;; esac ;;
esac
exit 0
EOF
# cosign: verify succeeds only for an image in $D/signatures whose
# certificate matches every constraint given (none given matches any).
cat >"$D/cosign" <<'EOF'
#!/usr/bin/env bash
D=/work/deps-fake
echo "cosign $*" >>"$D/calls"
op="$1"
shift
id=- iss=- repo=- ref=- trig=-
while [ $# -gt 1 ]; do
  case "$1" in
    --certificate-identity) id="$2"; shift 2 ;;
    --certificate-oidc-issuer) iss="$2"; shift 2 ;;
    --certificate-github-workflow-repository) repo="$2"; shift 2 ;;
    --certificate-github-workflow-ref) ref="$2"; shift 2 ;;
    --certificate-github-workflow-trigger) trig="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$op" = sign ]; then
  echo "$1 https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/main https://token.actions.githubusercontent.com lem-app/lem refs/heads/main push" >>"$D/signatures"
  exit 0
fi
[ "$op" = verify ] || exit 1
while read -r si sid siss srepo sref strig; do
  [ "$si" = "$1" ] || continue
  [ "$id" = - ] || [ "$id" = "$sid" ] || continue
  [ "$iss" = - ] || [ "$iss" = "$siss" ] || continue
  [ "$repo" = - ] || [ "$repo" = "$srepo" ] || continue
  [ "$ref" = - ] || [ "$ref" = "$sref" ] || continue
  [ "$trig" = - ] || [ "$trig" = "$strig" ] || continue
  exit 0
done <"$D/signatures"
exit 1
EOF
cat >"$DB/curl" <<'EOF'
#!/usr/bin/env bash
D=/work/deps-fake
echo "curl $*" >>"$D/calls"
while [ $# -gt 0 ]; do [ "$1" = -o ] && cp "$D/cosign" "$2"; shift; done
EOF
chmod +x "$DB/docker" "$DB/curl" "$D/cosign"
COSIGN_SUM="$(sha256sum <"$D/cosign" | cut -c1-64)"

# deps_tree: a fresh copy of the inputs, its pins naming the fake cosign.
deps_tree() {
  TREE="$D/tree"
  rm -rf "$TREE"
  cp -r /work/deps "$TREE"
  sed -i "s/^COSIGN_LINUX_AMD64_SHA256=.*/COSIGN_LINUX_AMD64_SHA256=$COSIGN_SUM/" "$TREE/deploy/pins.env"
}
deps_reset() {
  deps_tree
  rm -f "$DRT"/* "$D/registry" "$D/pullable" "$D/signatures" "$D/stderr"
  : >"$D/calls"
  : >"$D/registry"
  : >"$D/signatures"
}
# deps_run [VAR=value...] -- FUNCTION ARGS...: on a runner (GITHUB_ACTIONS,
# RUNNER_TEMP) unless the variables say otherwise, build.sh sourced afresh.
deps_run() {
  (
    unset LEM_BUILDER LEM_BUILDER_DAEMON LEM_BUILDER_OWN
    export GITHUB_ACTIONS=true RUNNER_TEMP="$DRT"
    while [ "$1" != -- ]; do export "${1?}"; shift; done
    shift
    export PATH="$DB:$PATH"
    # shellcheck source=../../lib/build.sh
    REPO_ROOT="$TREE" . "$REPO/scripts/lib/build.sh"
    "$@" 2>>"$D/stderr"
  )
}
h_of() { deps_run -- lem_deps_hash "$@"; }
fails() { ! "$@" >/dev/null 2>&1; }
specs() { REPO_ROOT=/work/deps bash -c '. /work/repo/scripts/lib/build.sh; printf "%s\n" "$LEM_DEPS_SPECS"'; }
# publish FILE STAGE DIGEST [signature fields...]: the registry holds
# the stage's tag at DIGEST, pullable, signed as given (default: main's).
publish() {
  local h
  h="$(h_of "$1" "$2")"
  echo "$REPO_DEPS:deps-$h $3" >>"$D/registry"
  echo "$REPO_DEPS@$3" >>"$D/pullable"
  shift 3
  [ "${1:-}" = unsigned ] && return 0
  echo "$REPO_DEPS@$(tail -1 "$D/registry" | cut -d' ' -f2) ${1:-$GOOD_ID} ${2:-$GH_ISS} ${3:-lem-app/lem} ${4:-refs/heads/main} ${5:-push}" >>"$D/signatures"
}
DG1=sha256:1111111111111111111111111111111111111111111111111111111111111111
DG2=sha256:2222222222222222222222222222222222222222222222222222222222222222
E2E=e2e/images/Dockerfile
RTF=web/tests-runtime/images/Dockerfile

# The hash: every spec hashes; the same stage in two Dockerfiles is one image.
deps_reset
hashes="$(while read -r f s a; do
  # shellcheck disable=SC2086
  h_of "$f" "$s" $a || echo FAIL
done <<<"$(specs)")"
check "deps: every dependency stage hashes (pinned bases, named files only)" \
  bash -c '! grep -q FAIL <<<"$1" && [ "$(grep -cE "^[0-9a-f]{64}$" <<<"$1")" = 9 ]' _ "$hashes"
check "deps: the runtime and e2e suites share their Go and dashboard stages" \
  bash -c '[ "$(sort -u <<<"$1" | grep -c .)" = 7 ]' _ "$hashes"
h_pw="$(h_of $E2E playwright-deps)"
h_rtpw="$(h_of $RTF playwright-deps)"
h_go="$(h_of $E2E go-deps)"
h_gt="$(h_of docker/go.Dockerfile go-deps TMUX=)"
check "deps: the build arguments are an input" test "$h_gt" != "$(h_of docker/go.Dockerfile go-deps TMUX=3.8a)"
# Planted: one byte of a lockfile.
printf 'x' >>"$TREE/e2e/tests/pnpm-lock.yaml"
check "deps: one byte of e2e/tests/pnpm-lock.yaml changes the e2e Playwright image" test "$(h_of $E2E playwright-deps)" != "$h_pw"
check "deps: ... and not the runtime suite's" test "$(h_of $RTF playwright-deps)" = "$h_rtpw"
deps_tree
sed -i '$ s/.$/x/' "$TREE/go.sum"
check "deps: one byte of go.sum changes the Go images" \
  bash -c '[ "$1" != "$2" ] && [ "$3" != "$4" ]' _ "$(h_of $E2E go-deps)" "$h_go" "$(h_of docker/go.Dockerfile go-deps TMUX=)" "$h_gt"
deps_tree
sed -i 's/^RUN go mod download && go mod verify$/RUN go mod download \&\& go mod verify \&\& true/' "$TREE/$E2E"
check "deps: a dependency stage's text is an input" test "$(h_of $E2E go-deps)" != "$h_go"
deps_tree
sed -i 's/^FROM node:26-bookworm-slim@sha256:c/FROM node:26-bookworm-slim@sha256:d/' "$TREE/docker/go.Dockerfile"
check "deps: the digest of a stage it copies from is an input" test "$(h_of docker/go.Dockerfile go-deps TMUX=)" != "$h_gt"
deps_tree
echo 'RUN true' >>"$TREE/$E2E"
check "deps: a later stage is not an input" test "$(h_of $E2E playwright-deps)" = "$h_pw"
deps_tree
sed -i 's/^\(FROM golang:1.27-bookworm\)@sha256:[0-9a-f]* AS go-deps$/\1 AS go-deps/' "$TREE/$E2E"
check "deps: a base not pinned by digest is refused" fails h_of $E2E go-deps
deps_tree
sed -i 's|^COPY go.mod go.sum ./$|COPY internal ./internal|' "$TREE/$E2E"
mkdir -p "$TREE/internal"
check "deps: a copied directory is refused" fails h_of $E2E go-deps
deps_tree
sed -i 's|^COPY go.mod go.sum ./$|ADD go.mod ./|' "$TREE/$E2E"
check "deps: ADD is refused" fails h_of $E2E go-deps

# Trust.
expect_ctx() { printf -- '--build-context\n%s=docker-image://%s@%s' "$1" "$REPO_DEPS" "$2"; }
deps_reset
publish $E2E go-deps $DG1
out="$(deps_run -- lem_deps_contexts $E2E)"
check "deps: an image main signed is used, by its digest" test "$out" = "$(expect_ctx go-deps $DG1)"
check "deps: ... pulled by that digest, after its signature is verified by digest" \
  bash -c 'grep -qx "docker pull -q $1@$2" "$3" && grep -q "^cosign verify .* $1@$2$" "$3" &&
    [ "$(grep -n "^cosign verify" "$3" | cut -d: -f1)" -lt "$(grep -n "^docker pull" "$3" | cut -d: -f1)" ]' _ "$REPO_DEPS" "$DG1" "$D/calls"
check "deps: ... and the cosign used is the one deploy/pins.env pins" grep -q "^curl .*cosign/releases/download/v[0-9.]*/cosign-linux-amd64" "$D/calls"

# Planted: an unsigned image with the right tag.
deps_reset
publish $E2E go-deps $DG1 unsigned
check "deps: an unsigned image with the right tag is refused (the stage is built)" test -z "$(deps_run -- lem_deps_contexts $E2E)"
check "deps: ... and not pulled" bash -c '! grep -q "^docker pull" "$1"' _ "$D/calls"
# Planted: signed, by another workflow, ref, repository, issuer or trigger.
for planted in "https://github.com/lem-app/lem/.github/workflows/go.yml@refs/heads/main|$GH_ISS|lem-app/lem|refs/heads/main|push|another workflow" \
  "https://github.com/lem-app/lem/.github/workflows/publish-main.yml@refs/heads/x|$GH_ISS|lem-app/lem|refs/heads/x|push|another ref" \
  "https://github.com/fork/lem/.github/workflows/publish-main.yml@refs/heads/main|$GH_ISS|fork/lem|refs/heads/main|push|another repository" \
  "$GOOD_ID|https://evil.example|lem-app/lem|refs/heads/main|push|another issuer" \
  "$GOOD_ID|$GH_ISS|lem-app/lem|refs/heads/main|pull_request|a pull request's run"; do
  IFS='|' read -r i1 i2 i3 i4 i5 what <<<"$planted"
  deps_reset
  publish $E2E go-deps $DG1 "$i1" "$i2" "$i3" "$i4" "$i5"
  check "deps: an image signed by $what is refused" test -z "$(deps_run -- lem_deps_contexts $E2E)"
done
# Planted: a signature on the tag's name, or on another digest, not on the
# digest the tag names.
deps_reset
h="$(h_of $E2E go-deps)"
echo "$REPO_DEPS:deps-$h $DG1" >>"$D/registry"
echo "$REPO_DEPS@$DG1" >>"$D/pullable"
echo "$REPO_DEPS:deps-$h $GOOD_ID $GH_ISS lem-app/lem refs/heads/main push" >>"$D/signatures"
echo "$REPO_DEPS@$DG2 $GOOD_ID $GH_ISS lem-app/lem refs/heads/main push" >>"$D/signatures"
check "deps: a tag is never trusted by its name (only the digest it names, signed)" test -z "$(deps_run -- lem_deps_contexts $E2E)"
# Planted: the environment names another registry and identity.
deps_reset
publish $E2E go-deps $DG1
out="$(deps_run LEM_DEPS_REPO=evil.example/x LEM_DEPS_IDENTITY=https://github.com/fork/lem/x.yml@refs/heads/main \
  LEM_DEPS_SPECS="$E2E go-build" -- lem_deps_contexts $E2E)"
check "deps: the environment cannot point a job at another registry or signer" \
  bash -c '[ "$1" = "$2" ] && ! grep -q "evil\|fork" "$3"' _ "$out" "$(expect_ctx go-deps $DG1)" "$D/calls"
# Planted: a cosign other than the pinned one.
deps_reset
publish $E2E go-deps $DG1
sed -i "s/^COSIGN_LINUX_AMD64_SHA256=.*/COSIGN_LINUX_AMD64_SHA256=$(printf '0%.0s' {1..64})/" "$TREE/deploy/pins.env"
out="$(deps_run -- lem_deps_contexts $E2E)"
check "deps: a cosign whose SHA-256 is not the pinned one is never run" \
  bash -c '[ -z "$1" ] && ! grep -q "^cosign" "$2"' _ "$out" "$D/calls"
deps_reset
publish $E2E go-deps $DG1
: >"$D/pullable"
check "deps: a failed pull falls back to building the stage" test -z "$(deps_run -- lem_deps_contexts $E2E)"
# Never for a release, a developer's machine, or a builder named in LEM_BUILDER.
for env in LEM_BUILDER_OWN=1 GITHUB_ACTIONS= LEM_BUILDER=lem; do
  deps_reset
  publish $E2E go-deps $DG1
  out="$(deps_run "$env" -- lem_deps_contexts $E2E)"
  check "deps: $env: no dependency image, no registry or cosign call" \
    bash -c '[ -z "$1" ] && ! grep -q "^docker\|^cosign\|^curl" "$2"' _ "$out" "$D/calls"
done
check "deps: no release Dockerfile among the dependency images" bash -c '! grep -q "deploy/\|release" <<<"$1"' _ "$(specs)"
check "deps: the release scripts never take a dependency image" \
  bash -c '! grep -q "lem_deps_\|lem_compose_build" "$1/scripts/release-build.sh" "$1/scripts/release-publish.sh"' _ "$REPO"
check "deps: go-test.sh and rt-box.sh pass the contexts to their build" \
  bash -c 'for f in go-test rt-box; do grep -q "mapfile -t DEPS < <(lem_deps_contexts " "$1/scripts/$f.sh" && grep -q "\"\${DEPS\[@\]}\"" "$1/scripts/$f.sh" || exit 1; done' _ "$REPO"

# The suites' compose builds: every target of a Dockerfile gets its stages.
deps_reset
publish $E2E go-deps $DG1
publish $E2E playwright-deps $DG2
printf '{"target":{"control":{"context":"%s","dockerfile":"e2e/images/Dockerfile"},"playwright":{"context":"%s/e2e","dockerfile":"../e2e/images/Dockerfile"},"rt":{"context":"%s","dockerfile":"web/tests-runtime/images/Dockerfile"}}}\n' \
  "$TREE" "$TREE" "$TREE" >"$D/def"
deps_run -- lem_compose_build docker compose >/dev/null
bake="$(grep '^docker buildx bake' "$D/calls")"
for t in control playwright; do
  check "deps: the compose build's $t target takes the published stages" \
    bash -c '[[ "$1" == *"--set $2.contexts.go-deps=docker-image://$3@$4"* && "$1" == *"--set $2.contexts.playwright-deps=docker-image://$3@$5"* ]]' \
    _ "$bake" "$t" "$REPO_DEPS" "$DG1" "$DG2"
done
check "deps: ... and the runtime suite's target the shared Go stage, not e2e's Playwright stage" \
  bash -c '[[ "$1" == *"--set rt.contexts.go-deps="* && "$1" != *"--set rt.contexts.playwright-deps="* ]]' _ "$bake"

# The publisher: signed already, nothing; otherwise built, pushed, signed.
deps_reset
while read -r f s a; do
  [ -n "$f" ] || continue
  # shellcheck disable=SC2086
  h="$(h_of "$f" "$s" $a)"
  grep -q "deps-$h " "$D/registry" && continue
  echo "$REPO_DEPS:deps-$h sha256:$(printf '%s' "$h" | sha256sum | cut -c1-64)" >>"$D/registry"
done <<<"$(specs)"
sed 's/^\([^ ]*\):deps-[0-9a-f]* \(.*\)$/\1@\2 '"${GOOD_ID//\//\\/}"' '"${GH_ISS//\//\\/}"' lem-app\/lem refs\/heads\/main push/' "$D/registry" |
  tail -n +2 >"$D/signatures"
deps_run COSIGN="$D/cosign" -- lem_deps_publish >/dev/null
check "deps: the publisher builds, pushes and signs only the image not signed yet" \
  bash -c '[ "$(grep -c "^docker buildx build" "$1")" = 1 ] && [ "$(grep -c "^docker push" "$1")" = 1 ] && [ "$(grep -c "^cosign sign" "$1")" = 1 ]' _ "$D/calls"
check "deps: ... and checks its signature as a job does" bash -c 'tail -1 "$1" | grep -q "^cosign verify --certificate-identity $2 "' _ "$D/calls" "$GOOD_ID"

# The workflows: only publish-main.yml may write packages, on a push to main.
W="$REPO/.github/workflows"
check "deps: no workflow but publish-main.yml grants packages: write" \
  bash -c '[ "$(grep -l "packages:[[:space:]]*write" "$1"/*.yml | xargs -n1 basename | sort -u)" = publish-main.yml ]' _ "$W"
check "deps: publish-main.yml runs on a push to main only" \
  bash -c '[ "$(awk "/^on:/ {f = 1; next} /^[^ #]/ {f = 0} f && NF" "$1")" = "$(printf "  push:\n    branches: [main]")" ]' _ "$W/publish-main.yml"
check "deps: the job that writes them runs only for main of this repository" \
  bash -c 'awk "/^  deps:/ {f = 1} f && /^    if:/ {print; exit}" "$1" | grep -qF "github.repository == '"'"'lem-app/lem'"'"' && github.event_name == '"'"'push'"'"' && github.ref == '"'"'refs/heads/main'"'"'"' _ "$W/publish-main.yml"
check "deps: lem_deps_publish runs from publish-main.yml alone" \
  bash -c '[ "$(grep -l lem_deps_publish "$1"/*.yml | xargs -n1 basename)" = publish-main.yml ]' _ "$W"
