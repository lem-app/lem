#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Compares what a control plane serves to browsers with what a signed release
# says it serves, and prints every difference.
#
#   scripts/verify-served.sh ORIGIN (--release vX.Y.Z | --release-dir DIR) [--pubkey FILE] [--no-signature]
#
#   ORIGIN         the control plane's public origin, https://host[:port]
#   --release      downloads lem-release.txt, its signature and the
#                  control-plane tarball from the GitHub release
#   --release-dir  a directory holding them already (gh release download)
#   --pubkey       the release key (default: lem-release.pub beside scripts/)
#   --no-signature trusts lem-release.txt unsigned: for tests only
#
# Plain bash, curl, sha256sum, tar, gzip, awk and minisign: nothing else of
# the repository runs. The release's tarball carries share/served-manifest.txt,
# the list of every file served to browsers with its hash; the signed
# manifest holds the tarball's hash. Each listed file is fetched from where a
# browser fetches it, plain and gzip-encoded. A file the server splices
# values into (the origins, the build) is compared with the release's file
# spliced with the values the deployment publishes at
# /.well-known/lem-served-manifest, each of which must have the only form
# that cannot change what the code does. The "uncovered" lines say what no
# check reaches. A check sees what this machine was sent, when it asked: a
# server can send another browser something else.

set -euo pipefail

usage() {
  echo "usage: $0 ORIGIN (--release vX.Y.Z | --release-dir DIR) [--pubkey FILE] [--no-signature]" >&2
  exit 2
}
die() { echo "verify-served: $*" >&2; exit 2; }
[ $# -ge 1 ] || usage
ORIGIN="$1"
shift
TAG=""
RDIR=""
PUB="$(dirname "$(readlink -f "$0")")/../lem-release.pub"
SIG=1
while [ $# -gt 0 ]; do
  case "$1" in
    --release) [ $# -ge 2 ] || usage; TAG="$2"; shift 2 ;;
    --release-dir) [ $# -ge 2 ] || usage; RDIR="$2"; shift 2 ;;
    --pubkey) [ $# -ge 2 ] || usage; PUB="$2"; shift 2 ;;
    --no-signature) SIG=0; shift ;;
    *) usage ;;
  esac
done
{ [ -n "$TAG" ] && [ -z "$RDIR" ]; } || { [ -z "$TAG" ] && [ -n "$RDIR" ]; } || usage
[[ "$ORIGIN" =~ ^https://([a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:([1-9][0-9]{0,4}))?$ ]] ||
  die "not an origin: $ORIGIN (want https://host[:port])"
HOST="${BASH_REMATCH[1]}"
for c in curl sha256sum tar gzip awk; do command -v "$c" >/dev/null || die "$c is required"; done

W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT
mkdir "$W/rel" "$W/x" "$W/got"
CURL=(curl -sS --proto =https --max-time 60)

# The release.
if [ -n "$TAG" ]; then
  [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] || die "not a release tag: $TAG"
  base="https://github.com/lem-app/lem/releases/download/$TAG"
  for f in lem-release.txt lem-release.txt.minisig; do
    "${CURL[@]}" -fL -o "$W/rel/$f" "$base/$f" || die "could not download $f of $TAG"
  done
else
  [ -f "$RDIR/lem-release.txt" ] || die "$RDIR holds no lem-release.txt"
  cp -- "$RDIR/lem-release.txt" "$W/rel/"
  [ ! -f "$RDIR/lem-release.txt.minisig" ] || cp -- "$RDIR/lem-release.txt.minisig" "$W/rel/"
fi
if [ "$SIG" = 1 ]; then
  command -v minisign >/dev/null || die "minisign is required to check the release's signature"
  [ -f "$PUB" ] || die "no release key at $PUB (--pubkey FILE)"
  minisign -Vq -p "$PUB" -m "$W/rel/lem-release.txt" >/dev/null || die "lem-release.txt does not verify with $PUB"
else
  echo "WARNING: the release's signature is not checked (--no-signature)"
fi
V="$(sed -n '2s/^version \([0-9][0-9.a-z-]*\)$/\1/p' "$W/rel/lem-release.txt")"
[ -n "$V" ] || die "lem-release.txt names no version"
[ -z "$TAG" ] || [ "v$V" = "$TAG" ] || die "the manifest is of $V, not $TAG"
T="lem-control_${V}_linux_amd64.tar.gz"
want="$(awk -v t="$T" '$1 == "file" && $4 == t {print $2}' "$W/rel/lem-release.txt")"
[ -n "$want" ] || die "release $V lists no $T"
if [ -n "$TAG" ]; then
  "${CURL[@]}" -fL -o "$W/rel/$T" "$base/$T" || die "could not download $T"
else
  cp -- "$RDIR/$T" "$W/rel/" 2>/dev/null || die "$RDIR holds no $T"
fi
[ "$(sha256sum <"$W/rel/$T" | cut -c1-64)" = "$want" ] || die "$T is not the file the signed manifest lists"
tar -xzf "$W/rel/$T" -C "$W/x" --no-same-owner --no-same-permissions
SHARE="$W/x/lem-control/share"
[ -f "$SHARE/served-manifest.txt" ] || die "release $V carries no served-manifest.txt: it predates the list"
grep -v '^uncovered ' "$SHARE/served-manifest.txt" | sed 1d >"$W/release"

# The deployment's list.
"${CURL[@]}" -f -o "$W/dep" "$ORIGIN/.well-known/lem-served-manifest" ||
  die "$ORIGIN serves no list at /.well-known/lem-served-manifest"
bad=0
fail() { echo "DIFFERS: $*"; bad=1; }
[ "$(head -n 1 "$W/dep")" = "$(head -n 1 "$SHARE/served-manifest.txt")" ] || fail "the list's format: $(head -n 1 "$W/dep")"
# Its lines without the served hashes must be the release's.
awk 'NR > 1 && $1 != "var" && $1 != "uncovered" { if ($4 == "spliced") print $1, $2, $3, $4; else print }' "$W/dep" >"$W/claimed"
if ! cmp -s "$W/release" "$W/claimed"; then
  fail "the deployment lists other files than release $V:"
  diff "$W/release" "$W/claimed" | sed -n 's/^< /  release:    /p; s/^> /  deployment: /p' | head -n 50 || true
fi

# The values it splices in, each held to the one form it may take.
var() { awk -v n="$1" '$1 == "var" && $2 == n { sub(/^var [^ ]+ ?/, ""); print; f = 1 } END { exit !f }' "$W/dep"; }
VARS="$W/vars"
: >"$VARS"
check_var() { # NAME REGEX-or-=EXACT
  local v
  v="$(var "$1")" || { fail "no value for $1"; return; }
  case "$2" in
    =*) [ "$v" = "${2#=}" ] || { fail "$1 is '$v', want '${2#=}'"; return; } ;;
    *) [[ "$v" =~ $2 ]] || { fail "$1 is '$v', which may change what the code does"; return; } ;;
  esac
  printf '%s\t%s\n' "$1" "$v" >>"$VARS"
}
install="curl -fsSL https://lem.gg/install.sh | sh"
site=""
if [ "$ORIGIN" = https://app.lem.gg ]; then site=https://lem.gg; else install="$install -s -- --cp $ORIGIN"; fi
check_var __BB_BUILD__ '^([0-9a-f]{12})?$'
check_var __BB_FILES__ '^([0-9a-f]{12})?$'
check_var __LEM_PUBLIC_ORIGIN__ "=$ORIGIN"
check_var __LEM_ORIGIN_SUFFIX__ '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$'
check_var __LEM_ORIGIN_PORT__ '^([1-9][0-9]{0,4})?$'
check_var __LEM_OWN_TAB__ '^(on)?$'
check_var __LEM_PROVIDERS__ "^[^<>\"'\\\\]*$"
check_var __LEM_INSTALL__ "=$install"
check_var __LEM_SITE__ "=$site"
check_var __LEM_STAGING__ "^[^<>\"'\\\\]*$"
val() { awk -F '\t' -v n="$1" '$1 == n { print $2 }' "$VARS"; }
SUFFIX="$(val __LEM_ORIGIN_SUFFIX__)"
PORT="$(val __LEM_ORIGIN_PORT__)"
FILES="$(val __BB_FILES__)"
OWN_TAB="$(val __LEM_OWN_TAB__)"

# A release file with the deployment's values spliced in, in one pass as the
# server does it: no value is read again for a placeholder.
splice() { # IN OUT
  awk 'NR == FNR { i = index($0, "\t"); n++; tok[n] = substr($0, 1, i - 1); val[n] = substr($0, i + 1); next }
    {
      s = $0; out = ""
      while ((i = index(s, "__")) > 0) {
        hit = 0
        for (k = 1; k <= n; k++) if (substr(s, i, length(tok[k])) == tok[k]) { hit = k; break }
        if (hit) { out = out substr(s, 1, i - 1) val[hit]; s = substr(s, i + length(tok[hit])) }
        else { out = out substr(s, 1, i); s = substr(s, i + 1) }
      }
      print out s
    }' "$VARS" "$1" >"$2"
  # awk ends every line with a line feed; the file's last one may have none.
  if [ -s "$1" ] && [ "$(tail -c 1 "$1" | od -An -tx1 | tr -d ' ')" != 0a ]; then truncate -s -1 "$2"; fi
}

label() { # PREFIX: a label host under the suffix, as a browser's frame has
  printf '%s%s.%s%s' "$1" aaaaaaaaaaaaaaaaaaaa "$SUFFIX" "${PORT:+:$PORT}"
}
checked=0
n=0
while read -r sum where file spliced; do
  n=$((n + 1))
  o="${where%%:*}"
  p="${where#*:}"
  p="${p//__BB_FILES__/$FILES}"
  hdr=()
  case "$o" in
    d) url="$ORIGIN$p" ;;
    a | r) url="https://$(label "$o")$p"; hdr=(-H "Sec-Fetch-Dest: iframe") ;;
    t)
      [ "$OWN_TAB" = on ] || continue # own tabs are off: nothing is served there
      url="https://$(label t)$p"
      [ "$p" != / ] || hdr=(-H "Sec-Fetch-Dest: document" -H "Sec-Fetch-Mode: navigate")
      ;;
    *) fail "an unknown origin in $where"; continue ;;
  esac
  src="$SHARE/$file"
  [ -f "$src" ] || { fail "$where: the release has no $file"; continue; }
  expect="$sum"
  if [ "$spliced" = spliced ]; then
    splice "$src" "$W/spliced"
    expect="$(sha256sum <"$W/spliced" | cut -c1-64)"
  fi
  [ "$(sha256sum <"$src" | cut -c1-64)" = "$sum" ] || fail "$where: the release's $file is not the file its list names"
  for enc in plain gzip; do
    flags=()
    [ "$enc" = plain ] || flags=(--compressed)
    code="$("${CURL[@]}" "${hdr[@]}" "${flags[@]}" -o "$W/got/f" -w '%{http_code}' "$url")" || code=000
    if [ "$code" != 200 ]; then
      fail "$where ($enc): HTTP $code from $url"
      continue
    fi
    got="$(sha256sum <"$W/got/f" | cut -c1-64)"
    [ "$got" = "$expect" ] || fail "$where ($enc): served $got, release $V gives $expect ($file)"
  done
  checked=$((checked + 1))
done <"$W/release"

echo "release $V, $ORIGIN: $checked of $n listed paths fetched and compared"
echo "not covered:"
sed -n 's/^uncovered /  /p' "$SHARE/served-manifest.txt"
if [ "$bad" = 0 ]; then
  echo "SAME: every listed file is served as release $V has it"
else
  echo "DIFFERENT: $ORIGIN does not serve what release $V says" >&2
  exit 1
fi
