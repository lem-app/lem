#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# ---------------------------------------------------------------------------
# The operator runbooks (docs/operations/*.md) are followed by hand on hosts
# nobody here can see, so a command or name in them that the tree no longer
# has fails on a real host first. Each class below is its own function;
# this check fails, in those documents' code (spans, ``` and ~~~ fences,
# indented blocks, lines continued with \), on:
#
#   docrefs_commands   a deploy/bin or scripts/ command given a subcommand
#                      its script does not handle, a bare lem-* command
#                      deploy/bin lacks, and a subcommand or flag that lem,
#                      lem-control, lem-admin (Go) or install.sh (and the
#                      `lem install` it runs) does not register;
#   docrefs_units      a unit systemctl or journalctl -u names, or a
#                      launchd job launchctl names, with no unit file in
#                      deploy/host/systemd or the engine;
#   docrefs_compose    a compose project, file, profile or service, and a
#                      container lem-<project>-<service>-1, the deploy
#                      compose files lack;
#   docrefs_images     a ghcr.io image neither deploy/ nor a workflow names;
#   docrefs_opt_paths  an /opt/lem/... path with no file at that path in
#                      the tree;
#   docrefs_required   a lem.env key the deploy scripts require that
#                      deploy/lem.env.example does not list.
#
# Repository paths, links, the flags of deploy/bin and scripts/, and LEM_*
# names read by code are scripts/check-docs.sh's. Not checked here: a unit
# or job named in prose (retired names are named on purpose), a flag
# inside an alternative list ([--a | --b]: the pipe reads as a pipeline),
# and host paths outside /opt/lem (the scripts build them from variables).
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

# docrefs_pieces DOC...: every shell command in the documents' code, one a
# line, as file:line<TAB>installer<TAB>command, quotes removed;
# installer is 1 when the code pipes install.sh into sh. A code span may
# run across a line break; a block line ending in \ goes on.
docrefs_pieces() {
  awk -v q="'" '
function code(s, loc,   n, p, j, inst) {
  gsub(/\\\|/, "|", s)
  sub(/(^|[ \t])#.*/, "", s)
  gsub(/"/, "", s); gsub(q, "", s)
  inst = (s ~ /install\.sh/) ? 1 : 0
  gsub(/&&|\|\||\$\(|[|;(){}`]/, "\n", s)
  n = split(s, p, "\n")
  for (j = 1; j <= n; j++) if (p[j] ~ /[^ \t]/) printf "%s\t%d\t%s\n", loc, inst, p[j]
}
function block(s) {
  if (s ~ /\\[ \t]*$/) { sub(/\\[ \t]*$/, " ", s); cont = cont s; return }
  code(cont s, FILENAME ":" FNR); cont = ""
}
FNR == 1 { fence = ""; open = 0; cont = ""; inlist = 0; prevblank = 1; indented = 0 }
{
  line = $0
  if (fence != "") {
    if (substr(line, 1, 3) == fence || line ~ "^[ \t]*" (fence == "```" ? "```" : "~~~")) { fence = ""; cont = ""; next }
    block(line); next
  }
  if (line ~ /^[ \t]*(```|~~~)/) { f = line; sub(/^[ \t]*/, "", f); fence = substr(f, 1, 3); open = 0; cont = ""; next }
  if (line ~ /^[ \t]*$/) { open = 0; prevblank = 1; next }
  if (line ~ /^ *([-*+]|[0-9]+\.) /) inlist = 1
  else if (line ~ /^[^ \t]/) inlist = 0
  if (!inlist && (line ~ /^(    |\t)/) && (prevblank || indented)) { indented = 1; prevblank = 0; block(line); next }
  indented = 0; prevblank = 0
  s = line
  if (open) {
    if (!match(s, /`/)) { pend = pend " " s; next }
    code(pend " " substr(s, 1, RSTART - 1), FILENAME ":" FNR); s = substr(s, RSTART + 1); open = 0
  }
  while (match(s, /`[^`]+`/)) { code(substr(s, RSTART + 1, RLENGTH - 2), FILENAME ":" FNR); s = substr(s, RSTART + RLENGTH) }
  if (match(s, /`/)) { open = 1; pend = substr(s, RSTART + 1) }
}' "$@"
}

# docrefs_command_refs: reads docrefs_pieces; prints, for each command of
# the tree at a command place, KIND<TAB>loc<TAB>command<TAB>word, KIND
# BARE (a bare lem-* command), SUB (its first word) or FLAG.
docrefs_command_refs() {
  awk -F '\t' '
function norm(x) { gsub(/^\[|\]$/, "", x); return x }
function args(key, w, n, from, sub1,   j, x, f) {
  for (j = from; j <= n; j++) {
    x = norm(w[j])
    if (x ~ /^--[a-z0-9][a-z0-9-]*(=.*)?$/) { f = x; sub(/=.*/, "", f); if (key !~ /^(deploy|scripts)\//) printf "FLAG\t%s\t%s\t%s\n", loc, key, f; continue }
    if (!sub1 || j != from || x !~ /^[a-z][a-z0-9-]*$/) continue
    printf "SUB\t%s\t%s\t%s\n", loc, key, x
    if (key == "lem-control" && x == "admin") { key = "lem-admin"; from = j + 1 }
  }
}
{
  loc = $1; inst = $2
  n = split($3, t, /[ \t]+/); k = 0
  for (j = 1; j <= n; j++) if (t[j] != "") w[++k] = t[j]
  n = k; i = 1; sudo = 0
  while (i <= n) {
    if (w[i] == "sudo") { sudo = 1; i++; while (i <= n && w[i] ~ /^-/) i++; continue }
    if (w[i] ~ /^(env|time|exec|!|then|do|else|if|while|until)$/) { i++; continue }
    if (w[i] ~ /^[A-Za-z_][A-Za-z0-9_]*=/) { i++; continue }
    if (w[i] == "ssh") { i++; while (i <= n && w[i] ~ /^-/) i++; i++; continue }
    if (w[i] == "systemd-run") { i++; while (i <= n && w[i] ~ /^-/) i++; continue }
    if (w[i] == ".") { i++; continue }
    break
  }
  if (i > n) next
  x = w[i]; sub(/^\/opt\/lem\//, "", x)
  if (x ~ /^(deploy\/bin|scripts)\/[A-Za-z0-9._-]+$/) {
    if (x == "deploy/bin/lem-admin") args("lem-admin", w, n, i + 1, 1); else args(x, w, n, i + 1, 1)
    next
  }
  if (x ~ /^lem-[a-z0-9-]*[a-z0-9]$/ && x != "lem-control" && (sudo || i < n)) {
    printf "BARE\t%s\t%s\t\n", loc, x
    if (x == "lem-admin") args("lem-admin", w, n, i + 1, 1); else args("deploy/bin/" x, w, n, i + 1, 1)
    next
  }
  if (x == "lem") { args("lem", w, n, i + 1, 1); next }
  if (x == "sh" && w[i + 1] == "-s" && w[i + 2] == "--" && inst) { args("install.sh", w, n, i + 3, 0); next }
  for (j = i; j <= n; j++) if (w[j] == "lem-control") { args("lem-control", w, n, j + 1, 1); next }
}'
}

docrefs_gofiles() { local d; for d in "$@"; do [ ! -d "$d" ] || find "$d" -maxdepth 1 -name '*.go' ! -name '*_test.go'; done; }
docrefs_noncomment() { grep -v '^[[:space:]]*#' "$1" 2>/dev/null || true; }

# The subcommands each Go command registers: lem's switch on args[0] (its
# case labels, a constant resolved), lem-control's os.Args[1] and args[0]
# comparisons, lem-control admin's command table.
docrefs_go_subcommands() {
  local files
  case "$1" in
    lem)
      [ -f cmd/lem/main.go ] || return 0
      mapfile -t files < <(docrefs_gofiles cmd/lem)
      local ids
      # The case labels of the switch on args[0], and of no other switch.
      ids="$(awk '/switch args\[0\] \{/ { on = 1; d = 0 } on { d += gsub(/\{/, "{"); d -= gsub(/\}/, "}"); if (/^[ \t]*case /) print; if (d <= 0 && !/switch args/) on = 0 }' cmd/lem/main.go |
        sed -E 's/^[[:space:]]*case //; s/:.*//' | tr ',' '\n' | sed -E 's/^[[:space:]]+|[[:space:]]+$//g')"
      grep -oE '^"[^"]+"$' <<<"$ids" | tr -d '"' || true
      local id
      for id in $(grep -E '^[A-Za-z_][A-Za-z0-9_]*$' <<<"$ids" || true); do
        sed -nE "s/^[[:space:]]*(const[[:space:]]+)?$id[[:space:]]*=[[:space:]]*\"([^\"]+)\".*/\2/p" "${files[@]}"
      done
      ;;
    lem-control)
      mapfile -t files < <(docrefs_gofiles cmd/lem-control)
      [ ${#files[@]} = 0 ] || sed -nE 's/.*(os\.Args\[1\]|args\[0\]) [!=]= "([^"]+)".*/\2/p' "${files[@]}"
      ;;
    lem-admin)
      mapfile -t files < <(docrefs_gofiles internal/cp/admin)
      [ ${#files[@]} = 0 ] || sed -nE 's/^[[:space:]]*"([a-z][a-z0-9-]*)":[[:space:]]*\{.*/\1/p; s/.*args\[0\] == "([^"-][^"]*)".*/\1/p' "${files[@]}"
      ;;
  esac
}
# The flags each Go command registers with package flag, or compares an
# argument with ("--note").
docrefs_go_flags() {
  local files
  case "$1" in
    lem | install.sh) mapfile -t files < <(docrefs_gofiles cmd/lem) ;;
    lem-control) mapfile -t files < <(docrefs_gofiles cmd/lem-control) ;;
    lem-admin) mapfile -t files < <(docrefs_gofiles internal/cp/admin) ;;
  esac
  [ ${#files[@]} -gt 0 ] || return 0
  sed -nE 's/.*\.(Bool|String|Int|Int64|Uint|Uint64|Float64|Duration|Func|BoolFunc|Var|TextVar|BoolVar|StringVar|IntVar|Int64Var|UintVar|Uint64Var|Float64Var|DurationVar)\([^"]*"([a-z0-9][a-z0-9-]*)".*/--\2/p' "${files[@]}"
  sed -nE 's/.*args\[[0-9]+\] [!=]= "(--[a-z0-9-]+)".*/\1/p' "${files[@]}"
}

# docrefs_commands PIECES: the class of commands, subcommands and flags.
docrefs_commands() {
  local kind loc cmd word known
  while IFS=$'\t' read -r kind loc cmd word; do
    [ -n "$kind" ] || continue
    case "$kind" in
      BARE) [ -f "deploy/bin/$cmd" ] || echo "$loc: $cmd: no such command in deploy/bin" ;;
      SUB)
        case "$cmd" in
          lem | lem-control | lem-admin)
            known="$(docrefs_go_subcommands "$cmd" | sort -u)"
            grep -qxF -- "$word" <<<"$known" || echo "$loc: $cmd $word: no such subcommand (the Go code registers: $(tr '\n' ' ' <<<"$known"))"
            ;;
          *)
            [ -f "$cmd" ] || continue # a missing command is BARE's or check-docs.sh's
            grep -qE -- "(^|[[:space:](|])$word[[:space:]]*(\)|\|)|=[[:space:]]*$word([[:space:]]|\]|;|$)" <(docrefs_noncomment "$cmd") ||
              echo "$loc: ${cmd##*/} $word: no such subcommand (no case arm or comparison in $cmd)"
            ;;
        esac
        ;;
      FLAG)
        known="$(docrefs_go_flags "$cmd")"
        [ "$cmd" != install.sh ] || known+=$'\n'"$(docrefs_noncomment install.sh | sed -nE 's/^[[:space:]]*(--[a-z0-9-]+)(=\*)?\).*/\1/p')"
        grep -qxF -- "$word" <<<"$known" || echo "$loc: $cmd $word: no such flag (not registered by its code)"
        ;;
    esac
  done < <(docrefs_command_refs <<<"$1")
}

# docrefs_units PIECES: the units systemctl and journalctl -u name, the
# jobs launchctl names; each needs its unit file.
docrefs_units() {
  local loc name
  while IFS=$'\t' read -r loc name; do
    [ -n "$name" ] || continue
    [ -e "deploy/host/systemd/$name" ] && continue
    [ -n "$(find internal cmd -name "$name" 2>/dev/null | head -n1)" ] && continue
    echo "$loc: $name: no unit file in deploy/host/systemd or the engine"
  done < <(awk -F '\t' '
{
  n = split($3, t, /[ \t]+/); k = 0
  for (j = 1; j <= n; j++) if (t[j] != "") w[++k] = t[j]
  for (i = 1; i <= k; i++) {
    if (w[i] == "systemctl") {
      verb = ""
      for (j = i + 1; j <= k; j++) {
        if (w[j] ~ /^-/) continue
        if (verb == "") { verb = w[j]; continue }
        if (w[j] ~ /^lem-[a-z0-9.-]+$/) print $1 "\t" ((w[j] ~ /\.(service|timer|socket|path)$/) ? w[j] : w[j] ".service")
      }
    }
    if (w[i] == "journalctl") for (j = i + 1; j < k; j++) if (w[j] == "-u" && w[j + 1] ~ /^lem-/) print $1 "\t" ((w[j + 1] ~ /\.(service|timer)$/) ? w[j + 1] : w[j + 1] ".service")
  }
  if ($3 ~ /launchctl/ || prev == $1) {
    s = $3
    while (match(s, /gg\.lem\.[a-z]+/)) { print $1 "\t" substr(s, RSTART, RLENGTH) ".plist"; s = substr(s, RSTART + RLENGTH) }
  }
  # $(...) splits the job path into pieces of the same line.
  prev = ($3 ~ /launchctl/ || prev == $1) ? $1 : ""
}' <<<"$1")
}

docrefs_compose_of() { grep -lE "^name: $1\$" deploy/*/compose.yaml 2>/dev/null | head -n1 || true; }

# docrefs_compose PIECES DOC...: docker compose's project (-p,
# --project-name) or file (-f, --file), profiles and services; and every
# container name lem-<project>-<service>-1 in the documents.
docrefs_compose() {
  local kind loc a b f
  while IFS=$'\t' read -r kind loc a b; do
    [ -n "$kind" ] || continue
    case "$kind" in
      P) [ -n "$(docrefs_compose_of "$a")" ] || echo "$loc: compose project $a: no deploy/*/compose.yaml has that name" ;;
      F) [ -f "$a" ] || echo "$loc: compose file $a: not in the tree" ;;
      R | S)
        case "$a" in */*) f="$a" ;; *) f="$(docrefs_compose_of "$a")" ;; esac
        [ -f "$f" ] || continue # the project or file is reported as P or F
        if [ "$kind" = R ]; then
          grep -qE "profiles:.*[[ ,]$b[], ]" "$f" || echo "$loc: compose profile $b: not in $f"
        else
          grep -qE "^  $b:" "$f" || echo "$loc: compose service $b: not in $f"
        fi
        ;;
    esac
  done < <(
    awk -F '\t' '
function val(j) { x = w[j]; if (x ~ /=/) { sub(/^[^=]*=/, "", x); return x } return w[j + 1] }
{
  n = split($3, t, /[ \t]+/); k = 0
  for (j = 1; j <= n; j++) if (t[j] != "") w[++k] = t[j]
  for (i = 1; i < k; i++) if (w[i] == "docker" && w[i + 1] == "compose") break
  if (i >= k) next
  proj = ""; file = ""; np = 0; j = i + 2
  while (j <= k && w[j] ~ /^-/) {
    if (w[j] ~ /^(-p|--project-name)(=|$)/) { proj = val(j); j += (w[j] ~ /=/) ? 1 : 2; continue }
    if (w[j] ~ /^(-f|--file)(=|$)/) { file = val(j); sub(/^\/opt\/lem\//, "", file); j += (w[j] ~ /=/) ? 1 : 2; continue }
    if (w[j] ~ /^--profile(=|$)/) { prof[++np] = val(j); j += (w[j] ~ /=/) ? 1 : 2; continue }
    j++
  }
  # A project or file from a variable says nothing about the tree.
  if (proj ~ /^\$/) proj = ""
  if (file ~ /^\$/) file = ""
  if (file != "") { print "F\t" $1 "\t" file; on = file } else if (proj != "") { print "P\t" $1 "\t" proj; on = proj } else next
  for (p = 1; p <= np; p++) print "R\t" $1 "\t" on "\t" prof[p]
  verb = w[j++]
  if (verb !~ /^(restart|stop|start|logs|up|rm|kill|exec|run|pull|create)$/) next
  for (; j <= k; j++) {
    if (w[j] ~ /^-/) continue
    if (w[j] ~ /^[a-z][a-z0-9_-]*$/) print "S\t" $1 "\t" on "\t" w[j]
    if (verb == "run" || verb == "exec") next
  }
}' <<<"$1"
    awk '
{
  t = $0
  while (match(t, /lem-(cp|turn)-[a-z0-9-]*[a-z0-9]-1/)) {
    m = substr(t, RSTART, RLENGTH); c = (RSTART > 1) ? substr(t, RSTART - 1, 1) : ""
    t = substr(t, RSTART + RLENGTH)
    if (c ~ /[A-Za-z0-9-]/ || substr(t, 1, 1) ~ /[A-Za-z0-9-]/) continue
    sub(/-1$/, "", m); p = (m ~ /^lem-cp-/) ? "lem-cp" : "lem-turn"; sub(/^lem-(cp|turn)-/, "", m)
    print "S\t" FILENAME ":" FNR "\t" p "\t" m
  }
}' "${@:2}"
  )
}

# docrefs_images DOC...: every ghcr.io image, whole, in deploy/ or a workflow.
docrefs_images() {
  local loc img
  while IFS=$'\t' read -r loc img; do
    grep -rqE -- "${img//./\\.}([^A-Za-z0-9._/-]|\$)" deploy .github/workflows 2>/dev/null ||
      echo "$loc: image $img: neither deploy/ nor a workflow names it"
  done < <(awk '{ t = $0; while (match(t, /ghcr\.io\/[a-z0-9._\/-]*[a-z0-9]/)) { print FILENAME ":" FNR "\t" substr(t, RSTART, RLENGTH); t = substr(t, RSTART + RLENGTH) } }' "$@")
}

# docrefs_opt_paths DOC...: /opt/lem/... is the bundle, this tree; a glob
# or a placeholder is not a path.
docrefs_opt_paths() {
  local loc p
  while IFS=$'\t' read -r loc p; do
    [ -e "$p" ] || echo "$loc: /opt/lem/$p: $p is not in the tree"
  done < <(awk '{
  t = $0
  while (match(t, /\/opt\/lem\/[A-Za-z0-9_.\/-]*[A-Za-z0-9_]/)) {
    m = substr(t, RSTART + 9, RLENGTH - 9); t = substr(t, RSTART + RLENGTH)
    if (substr(t, 1, 1) ~ /[-*?[<{]/) continue
    print FILENAME ":" FNR "\t" m
  }
}' "$@")
}

# docrefs_required: every key the deploy scripts require is in
# lem.env.example, which an operator starts from.
docrefs_required() {
  local src key
  while IFS=: read -r src key; do
    [ -n "$key" ] || continue
    grep -qE "^#? *$key=" deploy/lem.env.example 2>/dev/null ||
      echo "deploy/lem.env.example:1: $key: $src requires it, and lem.env.example does not list it"
  done < <(
    grep -roE 'lem_need LEM_[A-Z0-9_]+|\$LEM_ENV: LEM_[A-Z0-9_]+' deploy/bin deploy/host 2>/dev/null |
      sed -E 's/^([^:]*):(lem_need |\$LEM_ENV: )/\1:/' | sort -u -t: -k2,2 || true
  )
}

docs=(docs/operations/*.md)
[ ${#docs[@]} -gt 0 ] || { echo "check-doc-refs: no docs/operations/*.md here" >&2; exit 1; }
pieces="$(docrefs_pieces "${docs[@]}")"
found="$(
  docrefs_commands "$pieces"
  docrefs_units "$pieces"
  docrefs_compose "$pieces" "${docs[@]}"
  docrefs_images "${docs[@]}"
  docrefs_opt_paths "${docs[@]}"
  docrefs_required
  true
)"

[ -n "$found" ] || {
  echo "check-doc-refs: every command, subcommand, unit, compose name, image and /opt/lem path in docs/operations resolves."
  exit 0
}
found="$(sort -u <<<"$found" | sort -s -t: -k1,1 -k2,2n)"
while IFS= read -r m; do
  echo "$m" >&2
  r="${m#*:}"
  [ -z "${GITHUB_ACTIONS:-}" ] || printf '::error file=%s,line=%s,title=A dangling reference::%s (scripts/check-doc-refs.sh)\n' "${m%%:*}" "${r%%:*}" "${r#*: }"
done <<<"$found"
echo "check-doc-refs: $(wc -l <<<"$found") reference(s) the tree does not have. Correct the document to what the code does, or delete the sentence." >&2
exit 1
