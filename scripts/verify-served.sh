#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# Compares what a control plane serves to browsers with what a signed release
# says it serves, and prints every difference.
#
#   scripts/verify-served.sh ORIGIN [--release vX.Y.Z] [--release-dir DIR] [--pubkey FILE] [--no-signature]
#
#   ORIGIN         the control plane's public origin, https://host[:port]
#   --release      the release to compare with: downloaded from GitHub, or,
#                  with --release-dir, the version DIR must hold
#   --release-dir  a directory holding lem-release.txt, its .minisig and the
#                  control-plane tarball (gh release download)
#   --pubkey       the release key's minisign .pub file (default:
#                  lem-release.pub beside scripts/)
#   --no-signature trusts lem-release.txt unsigned, and the verdict says so
#
# It runs bash, curl, OpenSSL 3, sha256sum, tar, gzip, awk, grep, sed, diffutils
# and coreutils, and nothing else of the repository. The signature is checked as install.sh
# checks it: Ed25519 over BLAKE2b-512 (minisign's prehashed "ED"), the key ID,
# and the trusted comment, which must be "lem-release v3 <version>".
#
# The release's control-plane tarball carries share/served-manifest.txt (its
# format: internal/cp/serve/manifest.go). Each listed file is fetched from
# where a browser fetches it, plain and gzip-encoded, and compared, with the
# pinned response headers. A file the server splices values into is compared
# with the release's file spliced with the values the deployment publishes,
# each of which must have the one form that cannot change what the code does.
# A check sees what this client was sent, when it asked: a server can send
# another browser something else. The "uncovered" lines say what no check
# reaches.

set -euo pipefail

usage() {
  echo "usage: $0 ORIGIN [--release vX.Y.Z] [--release-dir DIR] [--pubkey FILE] [--no-signature]" >&2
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
[ -n "$TAG" ] || [ -n "$RDIR" ] || usage
[[ "$ORIGIN" =~ ^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[1-9][0-9]{0,4})?$ ]] ||
  die "not an origin: $ORIGIN (want https://host[:port])"
[ -z "$TAG" ] || [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] || die "not a release tag: $TAG"
for c in curl openssl sha256sum tar gzip awk od dd head tail cut sed tr wc cmp diff sort truncate mktemp readlink grep; do
  command -v "$c" >/dev/null || die "$c is required"
done

export LC_ALL=C
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT
mkdir "$W/rel" "$W/x" "$W/got"
size() { wc -c <"$1" | tr -d ' '; }

# get URL OUT MAX [curl options]: at most MAX bytes, https only; the status
# and headers in OUT.h. --max-filesize alone does nothing without a
# Content-Length, so the body is cut at MAX+1 too.
get() {
  local url="$1" out="$2" max="$3"
  shift 3
  { curl -sS --proto =https --max-time 60 --max-filesize "$max" -D "$out.h" -o - "$@" "$url" || :; } |
    head -c "$((max + 1))" >"$out"
  [ "$(size "$out")" -le "$max" ] || return 1
}
status() { awk '/^HTTP\// { c = $2 } END { print c + 0 }' "$1.h" 2>/dev/null || echo 0; }

# The release.
fetch_release() { # NAME MAX
  get "https://github.com/lem-app/lem/releases/download/$TAG/$1" "$W/rel/$1" "$2" -L --max-redirs 5 --proto-redir =https &&
    [ "$(status "$W/rel/$1")" = 200 ] || die "could not download $1 of $TAG (or it is larger than $2 bytes)"
}
from_dir() { # NAME MAX
  [ -f "$RDIR/$1" ] && [ "$(size "$RDIR/$1")" -le "$2" ] || die "$RDIR holds no $1 of at most $2 bytes"
  cp -- "$RDIR/$1" "$W/rel/$1"
}
if [ -n "$RDIR" ]; then
  from_dir lem-release.txt 16384
  [ "$SIG" = 0 ] || from_dir lem-release.txt.minisig 4096
else
  fetch_release lem-release.txt 16384
  [ "$SIG" = 0 ] || fetch_release lem-release.txt.minisig 4096
fi
M="$W/rel/lem-release.txt"

b64d() { openssl base64 -d -A; }
hex() { od -An -v -tx1 | tr -d ' \n'; }
bytes() { dd if="$1" bs=1 skip="$2" count="$3" 2>/dev/null; }
verified() { # DATA SIG: pkeyutl's success line, not its exit status alone
  local out
  out="$(openssl pkeyutl -verify -pubin -inkey "$W/key.pem" -rawin -in "$1" -sigfile "$2" 2>/dev/null)" &&
    [ "$out" = "Signature Verified Successfully" ]
}
TC=""
if [ "$SIG" = 1 ]; then
  [ -f "$PUB" ] || die "no release key at $PUB (--pubkey FILE)"
  [ "$(wc -l <"$PUB" | tr -d ' ')" = 2 ] || die "$PUB is not a minisign public key file"
  key="$(sed -n 2p "$PUB")"
  [[ "$key" =~ ^RW[A-Za-z0-9+/]{54}$ ]] || die "$PUB holds no minisign Ed25519 public key"
  printf '%s' "$key" | b64d >"$W/pub.bin"
  [ "$(bytes "$W/pub.bin" 0 2 | hex)" = 4564 ] || die "$PUB is not an Ed25519 key"
  printf '\060\052\060\005\006\003\053\145\160\003\041\000' >"$W/key.der"
  bytes "$W/pub.bin" 10 32 >>"$W/key.der"
  openssl pkey -pubin -inform DER -in "$W/key.der" -out "$W/key.pem" 2>/dev/null || die "OpenSSL 3 does not take $PUB as Ed25519"
  S="$W/rel/lem-release.txt.minisig"
  [ "$(wc -l <"$S" | tr -d ' ')" = 4 ] || die "the signature file is not four lines"
  l2="$(sed -n 2p "$S")"
  l3="$(sed -n 3p "$S")"
  l4="$(sed -n 4p "$S")"
  case "$l3" in "trusted comment: "*) TC="${l3#trusted comment: }" ;; *) die "the signature file is malformed" ;; esac
  [[ "$l2" =~ ^[A-Za-z0-9+/]{99}=$ ]] && [[ "$l4" =~ ^[A-Za-z0-9+/]{86}==$ ]] || die "the signature is malformed"
  printf '%s' "$l2" | b64d >"$W/sig.raw"
  [ "$(size "$W/sig.raw")" = 74 ] || die "the signature is not a minisign Ed25519 signature"
  case "$(bytes "$W/sig.raw" 0 2 | hex)" in
    4544) ;; # "ED": Ed25519 over BLAKE2b-512 of the file
    4564) die "the signature uses the legacy algorithm (Ed, over the raw file); Lem releases are signed prehashed (ED)" ;;
    *) die "the signature uses an unknown algorithm" ;;
  esac
  [ "$(bytes "$W/sig.raw" 2 8 | hex)" = "$(bytes "$W/pub.bin" 2 8 | hex)" ] || die "lem-release.txt is signed by another key than $PUB's"
  bytes "$W/sig.raw" 10 64 >"$W/sig.bin"
  openssl dgst -blake2b512 -binary -out "$W/digest" "$M" || die "OpenSSL cannot compute BLAKE2b-512"
  verified "$W/digest" "$W/sig.bin" || die "lem-release.txt does not verify with $PUB"
  cp -- "$W/sig.bin" "$W/gdata"
  printf '%s' "$TC" >>"$W/gdata"
  printf '%s' "$l4" | b64d >"$W/gsig.bin"
  verified "$W/gdata" "$W/gsig.bin" || die "the trusted comment's signature does not verify"
fi
[ "$(head -n 1 "$M")" = "lem-release v3" ] || die "lem-release.txt is not a lem-release v3 manifest"
V="$(sed -n '2s/^version \([0-9][0-9.a-z-]*\)$/\1/p' "$M")"
[ -n "$V" ] || die "lem-release.txt names no version"
[ "$SIG" = 0 ] || [ "$TC" = "lem-release v3 $V" ] || die "the trusted comment is '$TC', not 'lem-release v3 $V'"
[ -z "$TAG" ] || [ "v$V" = "$TAG" ] || die "the manifest is of $V, not $TAG"
T="lem-control_${V}_linux_amd64.tar.gz"
want="$(awk -v t="$T" '$1 == "file" && $4 == t {print $2}' "$M")"
[ -n "$want" ] || die "release $V lists no $T"
if [ -n "$RDIR" ]; then from_dir "$T" 536870912; else fetch_release "$T" 536870912; fi
[ "$(sha256sum <"$W/rel/$T" | cut -c1-64)" = "$want" ] || die "$T is not the file the signed manifest lists"
tar -xzf "$W/rel/$T" -C "$W/x" --no-same-owner --no-same-permissions
SHARE="$W/x/lem-control/share"
LIST="$SHARE/served-manifest.txt"
[ -f "$LIST" ] || die "release $V carries no served-manifest.txt: it predates the list"
[ "$(head -n 1 "$LIST")" = "lem-served v1" ] || die "release $V's list is of an unknown format: $(head -n 1 "$LIST")"

# The deployment's list: the release's, and one var line for each value.
get "$ORIGIN/.well-known/lem-served-manifest" "$W/dep" 1048576 ||
  die "$ORIGIN's list at /.well-known/lem-served-manifest is larger than 1 MiB"
[ "$(status "$W/dep")" = 200 ] || die "$ORIGIN serves no list at /.well-known/lem-served-manifest (HTTP $(status "$W/dep"))"
bad=0
fail() { echo "DIFFERS: $*"; bad=1; }
refuse() { echo "DIFFERS: $*"; echo "DIFFERENT: $ORIGIN's list is refused" >&2; exit 1; }
# A tab or a carriage return would let a value be read as more than one.
tr -d '\000' <"$W/dep" | cmp -s - "$W/dep" || refuse "$ORIGIN's list holds a NUL"
! grep -aq '[[:cntrl:]]' "$W/dep" || refuse "$ORIGIN's list holds a control character"
NAMES="__BB_BUILD__ __BB_FILES__ __LEM_PUBLIC_ORIGIN__ __LEM_ORIGIN_SUFFIX__ __LEM_ORIGIN_PORT__ __LEM_OWN_TAB__ __LEM_PROVIDERS__ __LEM_INSTALL__ __LEM_SITE__ __LEM_STAGING__"
declare -A VAL=()
while IFS= read -r l; do
  [[ "$l" =~ ^var\ ([A-Z_]+)( (.*))?$ ]] || refuse "a malformed var line in $ORIGIN's list: $l"
  n="${BASH_REMATCH[1]}"
  case " $NAMES " in *" $n "*) ;; *) refuse "$ORIGIN's list names an unknown value $n" ;; esac
  [ -z "${VAL[$n]+x}" ] || refuse "$ORIGIN's list names $n twice"
  [ -n "${BASH_REMATCH[2]}" ] || refuse "$ORIGIN publishes no value for $n"
  VAL[$n]="${BASH_REMATCH[3]}"
done < <(grep -a '^var' "$W/dep" || :)
for n in $NAMES; do [ -n "${VAL[$n]+x}" ] || refuse "$ORIGIN's list has no value for $n"; done
grep -av '^var' "$W/dep" >"$W/claimed" || :
if ! cmp -s "$LIST" "$W/claimed"; then
  fail "the deployment lists other files or headers than release $V:"
  diff "$LIST" "$W/claimed" | sed -n 's/^< /  release:    /p; s/^> /  deployment: /p' | head -n 50 || :
fi

# Each value held to the one form it may take: several land in JS strings.
VARS="$W/vars"
: >"$VARS"
varbad=0
check_var() { # NAME REGEX, or =EXACT
  local v="${VAL[$1]}"
  case "$2" in
    =*) [ "$v" = "${2#=}" ] || { fail "$1 is '$v', want '${2#=}'"; varbad=1; return 0; } ;;
    *) [[ "$v" =~ $2 ]] || { fail "$1 is '$v', which may change what the code does"; varbad=1; return 0; } ;;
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
check_var __LEM_PROVIDERS__ "^[^<>\"'\\\\[:cntrl:]]*$"
check_var __LEM_INSTALL__ "=$install"
check_var __LEM_SITE__ "=$site"
check_var __LEM_STAGING__ "^[^<>\"'\\\\[:cntrl:]]*$"
if [ "$varbad" = 1 ]; then
  echo "DIFFERENT: $ORIGIN publishes values release $V's code must not be given; nothing fetched" >&2
  exit 1
fi
SUFFIX="${VAL[__LEM_ORIGIN_SUFFIX__]}"
PORT="${VAL[__LEM_ORIGIN_PORT__]}"
FILES="${VAL[__BB_FILES__]}"
OWN_TAB="${VAL[__LEM_OWN_TAB__]}"
CPORT="${PORT:+:$PORT}"
LABEL=aaaaaaaaaaaaaaaaaaaa
echo "release $V, $ORIGIN: frames on *.$SUFFIX${CPORT}, own tabs ${OWN_TAB:-off}"

# A file with values spliced in, in one pass as the server does it: no value
# is read again for a placeholder.
splice() { # VARS IN OUT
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
    }' "$1" "$2" >"$3"
  # awk ends every line with a line feed; the file's last one may have none.
  if [ -s "$2" ] && [ "$(tail -c 1 "$2" | hex)" != 0a ]; then truncate -s -1 "$3"; fi
}

# The pinned headers, with this deployment's origins.
tab_ancestor=""
[ "$OWN_TAB" != on ] || tab_ancestor=" https://t$LABEL.$SUFFIX$CPORT"
printf '%s\t%s\n' __LEM_TAB_ANCESTOR__ "$tab_ancestor" __LEM_ORIGIN_SUFFIX__ "$SUFFIX" \
  __LEM_COLON_PORT__ "$CPORT" __LEM_PUBLIC_HOST__ "${ORIGIN#https://}" >"$W/hvars"
grep '^header ' "$LIST" >"$W/htmpl" || :
splice "$W/hvars" "$W/htmpl" "$W/hexp"
PINNED="$(sed -n 's/^pinned //p' "$LIST")"
[ -n "$PINNED" ] || die "release $V's list pins no header"
headers_differ() { # WHERE HEADERS: one line for each pinned header that is not the release's
  # A name is a token: a blank before the colon, or a folded line, would hide a header from a
  # comparison by name that a browser may still read.
  awk -v w="$1" -v pinned="$PINNED" -v token='^[A-Za-z0-9!#$%&'"'"'*+.^_`|~-]+$' '
    FNR == NR { if ($2 == w) { v = $0; sub(/^header [^ ]+ [^ ]+ /, "", v); want[tolower($3)] = v }; next }
    /^HTTP\// { split("", got); split("", cnt); next }
    {
      sub(/\r$/, ""); if ($0 == "") next
      if ($0 ~ /^[ \t]/) { print "a folded header line: " $0; next }
      i = index($0, ":")
      if (!i || substr($0, 1, i - 1) !~ token) { print "a header line with a malformed name: " $0; next }
      n = tolower(substr($0, 1, i - 1)); v = substr($0, i + 1); sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v)
      got[n] = v; cnt[n]++
    }
    END {
      k = split(pinned, P, " ")
      for (j = 1; j <= k; j++) {
        n = tolower(P[j])
        if (cnt[n] > 1) { print P[j] " sent " cnt[n] " times"; continue }
        g = (n in got) ? got[n] : "(none)"; e = (n in want) ? want[n] : "(none)"
        if (g != e) print P[j] " is \"" g "\", release gives \"" e "\""
      }
    }' "$W/hexp" "$2"
}

checked=0
n=0
while read -r sum where file spliced; do
  [[ "$sum" =~ ^[0-9a-f]{64}$ ]] || continue
  n=$((n + 1))
  o="${where%%:*}"
  p="${where#*:}"
  p="${p//__BB_FILES__/$FILES}"
  hdr=()
  case "$o" in
    d) url="$ORIGIN$p" ;;
    a | r)
      [ "$OWN_TAB" = on ] || [ "$where" != a:/__bb/open ] || continue # it hands on to an own tab: refused without them
      url="https://$o$LABEL.$SUFFIX$CPORT$p"
      hdr=(-H "Sec-Fetch-Dest: iframe")
      ;;
    t)
      [ "$OWN_TAB" = on ] || continue # own tabs are off: nothing is served there
      url="https://t$LABEL.$SUFFIX$CPORT$p"
      [ "$p" != / ] || hdr=(-H "Sec-Fetch-Dest: document" -H "Sec-Fetch-Mode: navigate")
      ;;
    *) fail "an unknown origin in $where"; continue ;;
  esac
  src="$SHARE/$file"
  [ -f "$src" ] || { fail "$where: the release has no $file"; continue; }
  [ "$(sha256sum <"$src" | cut -c1-64)" = "$sum" ] || fail "$where: the release's $file is not the file its list names"
  expect="$sum"
  if [ "$spliced" = spliced ]; then
    splice "$VARS" "$src" "$W/spliced"
    expect="$(sha256sum <"$W/spliced" | cut -c1-64)"
  fi
  for enc in plain gzip; do
    flags=()
    [ "$enc" = plain ] || flags=(--compressed)
    if ! get "$url" "$W/got/f" 67108864 "${hdr[@]}" "${flags[@]}"; then
      fail "$where ($enc): larger than 64 MiB"
      continue
    fi
    code="$(status "$W/got/f")"
    if [ "$code" != 200 ]; then
      fail "$where ($enc): HTTP $code from $url"
      continue
    fi
    got="$(sha256sum <"$W/got/f" | cut -c1-64)"
    [ "$got" = "$expect" ] || fail "$where ($enc): served $got, release $V gives $expect ($file)"
    while IFS= read -r d; do fail "$where ($enc): $d"; done < <(headers_differ "$where" "$W/got/f.h")
  done
  checked=$((checked + 1))
done <"$LIST"

echo "$checked of $n listed paths fetched and compared, with their pinned headers"
echo "not covered:"
sed -n 's/^uncovered /  /p' "$LIST"
[ "$SIG" = 1 ] || echo "WARNING: the release's signature was not checked (--no-signature)"
if [ "$bad" = 0 ]; then
  if [ "$SIG" = 1 ]; then
    echo "SAME: every listed file is served as the signed release $V has it"
  else
    echo "SAME AS AN UNSIGNED RELEASE: every listed file is served as this unverified $V has it"
  fi
else
  echo "DIFFERENT: $ORIGIN does not serve what release $V says" >&2
  exit 1
fi
