#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# The operator runbooks (docs/operations/*.md) are followed by hand on hosts
# nobody here can see, so a command, flag or name in them that the tree no
# longer has fails on a real host first. This check fails on, in those
# documents:
#
#   - a repository path (deploy/..., scripts/..., cmd/..., internal/...,
#     docker/..., e2e/..., also as /opt/lem/deploy/... or ../../...) or a
#     relative link that does not exist;
#   - a command of the tree, at a command's place in a code span or block,
#     given a --flag or a subcommand its code does not handle: the deploy
#     scripts (path-qualified anywhere; bare lem-* names with an argument
#     or after sudo), scripts/*, lem-admin and lem-control (Go), the
#     engine's `lem`, and install.sh's flags after `sh -s --`;
#   - a LEM_* name that nothing in deploy/, cmd/, internal/, e2e/ or
#     install.sh reads, and a lem.env key the deploy scripts require that
#     deploy/lem.env.example does not list;
#   - a lem-* systemd unit or gg.lem.* launchd job that neither deploy/ nor
#     the engine has; a compose project, profile or service (`docker compose
#     -p`, container names lem-<project>-<service>-1) that the deploy compose
#     files lack; a ghcr.io image that neither deploy/ nor a workflow names.
#
# A flag named alone, a lem-* name alone and host paths (/etc/lem/...,
# built from variables in the scripts) are not checked: alone they cannot
# be told apart from a resource name, and the scripts assemble the paths.
#
# Usage:
#   ./scripts/check-doc-refs.sh        the repository
#   ./scripts/check-doc-refs.sh DIR    a tree laid out like the repository
#                                      (the harness test's planted tree)
#
# Exits 0 when every reference resolves, 1 otherwise. In GitHub Actions it
# also emits ::error annotations.
# ---------------------------------------------------------------------------

set -euo pipefail

if [ $# -gt 0 ]; then
  cd "$1"
else
  cd "$(git rev-parse --show-toplevel)"
fi

shopt -s nullglob
docs=(docs/operations/*.md)
[ ${#docs[@]} -gt 0 ] || { echo "check-doc-refs: no docs/operations/*.md here" >&2; exit 1; }

# Every reference, one per line: KIND<TAB>file:line<TAB>a<TAB>b.
refs="$(awk -v q="'" '
function emit(k, a, b) { printf "%s\t%s:%d\t%s\t%s\n", k, FILENAME, FNR, a, b }
function text(s,   m, c) {
  # Repository paths: at a word boundary, so /etc/docker/... is not docker/.
  while (match(s, /(^|[^A-Za-z0-9_.\/-])(\.\.\/\.\.\/|\/opt\/lem\/)?(deploy|scripts|docker|internal|cmd|e2e)\/[A-Za-z0-9_.\/-]*[A-Za-z0-9_]/)) {
    m = substr(s, RSTART, RLENGTH); s = substr(s, RSTART + RLENGTH)
    sub(/^[^.\/A-Za-z]/, "", m); sub(/^(\.\.\/\.\.\/|\/opt\/lem\/)/, "", m)
    emit("P", m, "")
  }
}
function links(s,   m) {
  while (match(s, /\]\([^) ]+\)/)) {
    m = substr(s, RSTART + 2, RLENGTH - 3); s = substr(s, RSTART + RLENGTH)
    if (m ~ /^(https?:|mailto:|#)/) continue
    sub(/#.*/, "", m)
    emit("L", m, "")
  }
}
function names(s,   t, m, c) {
  t = s
  while (match(t, /LEM_[A-Z0-9_]*[A-Z0-9]/)) {
    m = substr(t, RSTART, RLENGTH); c = (RSTART > 1) ? substr(t, RSTART - 1, 1) : ""
    t = substr(t, RSTART + RLENGTH)
    if (c !~ /[A-Za-z0-9_]/) emit("K", m, "")
  }
  t = s
  while (match(t, /lem-[a-z0-9-]*[a-z0-9]\.(service|timer)/)) {
    m = substr(t, RSTART, RLENGTH); c = (RSTART > 1) ? substr(t, RSTART - 1, 1) : ""
    t = substr(t, RSTART + RLENGTH)
    if (c !~ /[A-Za-z0-9.-]/) emit("U", m, "")
  }
  t = s
  while (match(t, /gg\.lem\.[a-z]+/)) { emit("U", substr(t, RSTART, RLENGTH), ""); t = substr(t, RSTART + RLENGTH) }
  t = s
  while (match(t, /lem-(cp|turn)-[a-z]+-1/)) {
    m = substr(t, RSTART, RLENGTH); c = (RSTART > 1) ? substr(t, RSTART - 1, 1) : ""
    t = substr(t, RSTART + RLENGTH)
    if (c ~ /[A-Za-z0-9-]/ || substr(t, 1, 1) ~ /[A-Za-z0-9-]/) continue
    sub(/-1$/, "", m)
    if (m ~ /^lem-cp-/) { sub(/^lem-cp-/, "", m); emit("V", "lem-cp", m) } else { sub(/^lem-turn-/, "", m); emit("V", "lem-turn", m) }
  }
  t = s
  while (match(t, /ghcr\.io\/[a-z0-9._\/-]*[a-z0-9]/)) { emit("I", substr(t, RSTART, RLENGTH), ""); t = substr(t, RSTART + RLENGTH) }
}
function isflag(x) { return x ~ /^--[a-z0-9][a-z0-9-]*(=.*)?$/ }
# A subcommand is the word right after the command (after `lem-control
# admin`, the next one too): a later word may be the value of a flag.
function args(key, w, n, from,   j, f) {
  for (j = from; j <= n; j++) {
    if (isflag(w[j])) { f = w[j]; sub(/=.*/, "", f); emit("F", key, f); continue }
    if (j != from || w[j] !~ /^[a-z][a-z0-9-]*$/) continue
    emit("S", key, w[j])
    if (key == "lem-control" && w[j] == "admin") { key = "lem-admin"; from = j + 1 }
  }
}
function piece(p, inst,   n, t, w, k, i, j, x, verb, proj) {
  n = split(p, t, /[ \t]+/); k = 0
  for (j = 1; j <= n; j++) if (t[j] != "") w[++k] = t[j]
  n = k; if (n == 0) return
  i = 1; sudo = 0
  while (i <= n) {
    if (w[i] == "sudo") { sudo = 1; i++; while (i <= n && w[i] ~ /^-/) i++; continue }
    if (w[i] ~ /^(env|time|exec|!|then|do|else|if|while|until)$/) { i++; continue }
    if (w[i] ~ /^[A-Za-z_][A-Za-z0-9_]*=/) { i++; continue }
    if (w[i] == "ssh") { i++; while (i <= n && w[i] ~ /^-/) i++; i++; continue }
    if (w[i] == "systemd-run") { i++; while (i <= n && w[i] ~ /^-/) i++; continue }
    if (w[i] == ".") { i++; continue }
    break
  }
  # A path of the tree runs wherever it stands.
  for (j = 1; j <= n; j++) {
    x = w[j]
    if (x ~ /^(\/opt\/lem\/)?(deploy\/[a-z]+|scripts)\/[A-Za-z0-9._-]+$/) {
      sub(/^\/opt\/lem\//, "", x); args(x, w, n, j + 1)
      return
    }
  }
  if (i > n) return
  x = w[i]
  if (x ~ /^lem-[a-z0-9-]*[a-z0-9]$/ && x != "lem-control" && (sudo || i < n)) { emit("B", x, ""); args("bare:" x, w, n, i + 1); return }
  if (x == "lem") { args("lem", w, n, i + 1); return }
  if (x == "sh" && w[i + 1] == "-s" && w[i + 2] == "--" && inst) { args("install.sh", w, n, i + 3); return }
  if (x == "docker" && w[i + 1] == "compose") {
    proj = ""; j = i + 2
    while (j <= n && w[j] ~ /^-/) {
      if (w[j] == "-p" || w[j] == "--project-name") { proj = w[j + 1]; j += 2; continue }
      if (w[j] == "--profile") { emit("R", proj, w[j + 1]); j += 2; continue }
      j++
    }
    if (proj == "") return
    emit("D", proj, "")
    verb = w[j++]
    if (verb !~ /^(restart|stop|start|logs|up|rm|kill|exec|run|pull|create)$/) return
    for (; j <= n; j++) {
      if (w[j] ~ /^-/) continue
      if (w[j] ~ /^[a-z][a-z0-9_-]*$/) emit("V", proj, w[j])
      if (verb == "run" || verb == "exec") return
    }
    return
  }
  if (x == "systemctl") {
    j = i + 1; verb = ""
    for (; j <= n; j++) {
      if (w[j] ~ /^-/) continue
      if (verb == "") { verb = w[j]; continue }
      if (w[j] ~ /^lem-[a-z0-9.-]+$/) emit("U", (w[j] ~ /\./) ? w[j] : w[j] ".service", "")
    }
    return
  }
  if (x == "journalctl") {
    for (j = i + 1; j < n; j++) if (w[j] == "-u" && w[j + 1] ~ /^lem-/) emit("U", (w[j + 1] ~ /\./) ? w[j + 1] : w[j + 1] ".service", "")
    return
  }
  # lem-control as a command: in a container (docker run IMAGE lem-control ...) or alone.
  for (j = i; j <= n; j++) if (w[j] == "lem-control") { args("lem-control", w, n, j + 1); return }
}
function code(s,   n, p, j, inst) {
  gsub(/\\\|/, "|", s)
  sub(/(^|[ \t])#.*/, "", s)
  gsub(/"/, "", s); gsub(q, "", s)
  inst = (s ~ /install\.sh/)
  gsub(/&&|\|\||\$\(|[|;(){}`]/, "\n", s)
  n = split(s, p, "\n")
  for (j = 1; j <= n; j++) piece(p[j], inst)
}
# A code span may run across a line break, so an unclosed one is carried
# to the next line of its paragraph.
FNR == 1 { fence = 0; open = 0 }
/^[ \t]*```/ { fence = !fence; open = 0; next }
/^[ \t]*$/ { open = 0 }
{
  line = $0
  text(line); links(line); names(line)
  if (fence) { code(line); next }
  s = line
  if (open) {
    if (!match(s, /`/)) { pend = pend " " s; next }
    code(pend " " substr(s, 1, RSTART - 1)); s = substr(s, RSTART + 1); open = 0
  }
  while (match(s, /`[^`]+`/)) { code(substr(s, RSTART + 1, RLENGTH - 2)); s = substr(s, RSTART + RLENGTH) }
  if (match(s, /`/)) { open = 1; pend = substr(s, RSTART + 1) }
}
' "${docs[@]}")"

found=()
fail() { found+=("$1: $2"); }

noncomment() { grep -v '^[[:space:]]*#' "$1" 2>/dev/null || true; }
gofiles() { local d; for d in "$@"; do [ -d "$d" ] && find "$d" -maxdepth 1 -name '*.go' ! -name '*_test.go'; done; }
# The files whose code handles a command's arguments.
handlers() {
  case "$1" in
    lem) gofiles cmd/lem ;;
    lem-control) gofiles cmd/lem-control ;;
    lem-admin) echo deploy/bin/lem-admin; gofiles internal/cp/admin ;;
    install.sh) echo install.sh; gofiles cmd/lem ;; # the rest goes to `lem install`
    */lem-admin) echo "$1"; gofiles internal/cp/admin ;;
    *) echo "$1" ;;
  esac
}
has_flag() { # flag, files...
  local f="$1" x
  shift
  for x in "$@"; do
    case "$x" in
      *.go) grep -qE -- "\"(--)?${f#--}\"" "$x" && return 0 ;;
      *) grep -qE -- "(^|[^A-Za-z0-9-])$f([^A-Za-z0-9-]|$)" <(noncomment "$x") && return 0 ;;
    esac
  done
  return 1
}
has_word() { # word, files...: a case arm or a comparison in a script, a string in Go
  local w="$1" x
  shift
  for x in "$@"; do
    case "$x" in
      *.go) grep -qF -- "\"$w\"" "$x" && return 0 ;;
      *) grep -qE -- "(^|[[:space:](|])\"?$w\"?[[:space:]]*(\)|\|)|=[[:space:]]*\"?$w\"?([[:space:]]|\]|;|$)" <(noncomment "$x") && return 0 ;;
    esac
  done
  return 1
}
compose_of() { grep -lE "^name: $1\$" deploy/*/compose.yaml 2>/dev/null | head -n1 || true; }

# The names the code reads, once.
known_keys="$(
  for d in deploy cmd internal e2e install.sh; do
    [ ! -e "$d" ] || grep -rhoE --exclude='*.md' 'LEM_[A-Z0-9_]*[A-Z0-9]' "$d" 2>/dev/null || true
  done | sort -u
)"

while IFS=$'\t' read -r kind loc a b; do
  [ -n "$kind" ] || continue
  case "$kind" in
    P) [ -e "$a" ] || fail "$loc" "$a does not exist" ;;
    L) [ -e "$(dirname "${loc%%:*}")/$a" ] || fail "$loc" "the link $a leads nowhere" ;;
    K) grep -qxF -- "$a" <<<"$known_keys" || fail "$loc" "$a: nothing in deploy/, cmd/, internal/, e2e/ or install.sh reads it" ;;
    U)
      [ -e "deploy/host/systemd/$a" ] && continue
      [ -n "$(find internal cmd -name "$a" -o -name "$a.plist" 2>/dev/null | head -n1)" ] && continue
      grep -rqF --include='*.go' -- "$a" cmd internal 2>/dev/null && continue
      fail "$loc" "$a: no such unit or job in deploy/host/systemd or the engine"
      ;;
    D) [ -n "$(compose_of "$a")" ] || fail "$loc" "compose project $a: no deploy/*/compose.yaml has that name" ;;
    R)
      f="$(compose_of "$a")"
      [ -z "$a" ] || [ -z "$f" ] || grep -qE "profiles:.*[[ ,]$b[], ]" "$f" || fail "$loc" "compose profile $b: not in $f"
      ;;
    V)
      f="$(compose_of "$a")"
      if [ -z "$f" ]; then fail "$loc" "compose project $a: no deploy/*/compose.yaml has that name"; continue; fi
      grep -qE "^  $b:" "$f" || fail "$loc" "compose service $b: not in $f (project $a)"
      ;;
    B) [ -f "deploy/bin/$a" ] || fail "$loc" "$a: no such command in deploy/bin" ;;
    I) grep -rqF -- "$a" deploy .github/workflows 2>/dev/null || fail "$loc" "image $a: neither deploy/ nor a workflow names it" ;;
    F | S)
      cmd="$a"
      case "$cmd" in
        bare:*)
          cmd="deploy/bin/${cmd#bare:}"
          [ -f "$cmd" ] || continue # reported as B
          ;;
        lem | lem-control | lem-admin | install.sh) ;;
        *) [ -f "$cmd" ] || continue ;; # its path is reported as P
      esac
      mapfile -t files < <(handlers "$cmd")
      where="$(for x in "${files[@]}"; do case "$x" in *.go) dirname "$x" ;; *) echo "$x" ;; esac; done | sort -u | tr '\n' ' ')"
      if [ "$kind" = F ]; then
        has_flag "$b" "${files[@]}" || fail "$loc" "${cmd##*/} $b: no such flag in ${where% }"
      else
        has_word "$b" "${files[@]}" || fail "$loc" "${cmd##*/} $b: no such subcommand in ${where% }"
      fi
      ;;
  esac
done <<<"$refs"

# Every key the deploy scripts require is in lem.env.example, which an
# operator starts from.
while IFS=: read -r src key; do
  [ -n "$key" ] || continue
  grep -qE "^#? *$key=" deploy/lem.env.example 2>/dev/null ||
    fail "deploy/lem.env.example:1" "$key: $src requires it, and lem.env.example does not list it"
done < <(
  grep -roE 'lem_need LEM_[A-Z0-9_]+|\$LEM_ENV: LEM_[A-Z0-9_]+' deploy/bin deploy/host 2>/dev/null |
    sed -E 's/^([^:]*):(lem_need |\$LEM_ENV: )/\1:/' | sort -u -t: -k2,2
)

[ ${#found[@]} -gt 0 ] || {
  echo "check-doc-refs: every path, command, flag, key, unit, service and image in docs/operations resolves."
  exit 0
}
mapfile -t found < <(printf '%s\n' "${found[@]}" | sort -u | sort -s -t: -k1,1 -k2,2n)
for m in "${found[@]}"; do
  echo "$m" >&2
  p="${m%%:*}"
  r="${m#*:}"
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,line=%s,title=A dangling reference::%s (scripts/check-doc-refs.sh)\n' "$p" "${r%%:*}" "${r#*: }"
done
echo "check-doc-refs: ${#found[@]} reference(s) the tree does not have. Correct the document to what the code does, or delete the sentence." >&2
exit 1
