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
# The host rules (AGENTS.md, "Run things in containers") as a Claude Code PreToolUse hook on Bash
# (.claude/settings.json). It refuses a command line that would, on the host:
#   - build, test or run Go or Node: go build|test|vet|run|install|generate,
#     gofmt, node, nodejs, npm, npx, pnpm, pnpx, yarn, tsc, playwright;
#   - prune Docker globally: docker system|image|container|volume|network
#     prune without --filter label=org.lem.harness..., docker builder|buildx
#     prune without that filter or --builder lem;
#   - bind-mount $HOME, a directory above it, or ~/.lem (or below it) with
#     docker run|create or compose (-v/--volume, --mount type=bind).
# It looks through ;, &&, ||, |, &, subshells, $(...), backquotes, bash -c,
# eval, env, sudo, xargs, timeout, find -exec and the like; quoted text and
# heredoc bodies are data, not commands. Everything else passes: the repo's
# scripts (scripts/*.sh, deploy/bin/*), docker build, docker run of an image
# (what runs inside it is the container's business), git, gh.
#
# It catches the honest mistake; it is not a sandbox. A command hidden in a
# variable or a heredoc fed to a shell is not seen.
#
#   scripts/hooks/host-guard.sh                 hook input (JSON) on stdin
#   scripts/hooks/host-guard.sh --command CMD   check one command line
#                                               (cwd: $PWD)
# Exit 0: allowed. Exit 2: refused, the reason on stderr (Claude Code shows
# it to the model and does not run the command). The table-driven test is in
# scripts/test/harness-test.sh.
# ---------------------------------------------------------------------------

set -uo pipefail

# --- JSON: one string member, by path (mawk and gawk: a host may have no jq) -
# Prints the value of tool_input.command (WANT=command) or cwd (WANT=cwd).
read -r -d '' JSON_AWK <<'EOF'
function hexval(h,   i, v, c) {
  v = 0
  for (i = 1; i <= 4; i++) { c = index("0123456789abcdef", tolower(substr(h, i, 1))); v = v * 16 + (c ? c - 1 : 0) }
  return v
}
{ s = s (NR > 1 ? "\n" : "") $0 }
END {
  n = length(s); i = 1; d = 0; key[0] = ""
  while (i <= n) {
    c = substr(s, i, 1)
    if (c == "{" || c == "[") { d++; key[d] = ""; i++; continue }
    if (c == "}" || c == "]") { d--; i++; continue }
    if (c != "\"") { i++; continue }
    v = ""; i++
    while (i <= n) {
      c = substr(s, i, 1)
      if (c == "\"") { i++; break }
      if (c == "\\") {
        e = substr(s, i + 1, 1); i += 2
        if (e == "n") v = v "\n"
        else if (e == "t") v = v "\t"
        else if (e == "r") v = v "\r"
        else if (e == "b" || e == "f") v = v " "
        else if (e == "u") { u = hexval(substr(s, i, 4)); i += 4; v = v (u > 0 && u < 128 ? sprintf("%c", u) : "?") }
        else v = v e
        continue
      }
      v = v c; i++
    }
    j = i
    while (j <= n && substr(s, j, 1) ~ /[ \t\r\n]/) j++
    if (substr(s, j, 1) == ":") { key[d] = v; i = j + 1; continue }
    if ((WANT == "command" && d == 2 && key[1] == "tool_input" && key[2] == "command") ||
        (WANT == "cwd" && d == 1 && key[1] == "cwd")) { printf "%s", v; exit }
  }
}
EOF

# --- the shell tokenizer ------------------------------------------------------
# Reads a command line; prints one simple command per line, its words
# separated by \037 (a newline inside a word is \036). The commands inside
# $(...) and backquotes are printed as commands of their own; heredoc bodies
# and comments are skipped.
read -r -d '' TOK_AWK <<'EOF'
function readhd(s, i,    n, strip, d, c, q) {
  n = length(s); strip = 0
  if (substr(s, i, 1) == "-") { strip = 1; i++ }
  while (i <= n && substr(s, i, 1) ~ /[ \t]/) i++
  d = ""
  while (i <= n) {
    c = substr(s, i, 1)
    if (c == "'" || c == "\"") { q = c; i++; while (i <= n && substr(s, i, 1) != q) { d = d substr(s, i, 1); i++ } i++; continue }
    if (c == "\\") { d = d substr(s, i + 1, 1); i += 2; continue }
    if (c ~ /[ \t\n;&|<>()]/) break
    d = d c; i++
  }
  hdn[LV]++; hdd[LV, hdn[LV]] = d; hdt[LV, hdn[LV]] = strip
  return i
}
# i is just after a newline: skip the pending heredocs' bodies.
function skiphd(s, i,    n, k, e, line) {
  n = length(s)
  for (k = 1; k <= hdn[LV]; k++) {
    while (i <= n) {
      e = index(substr(s, i), "\n")
      if (e == 0) { line = substr(s, i); i = n + 1 } else { line = substr(s, i, e - 1); i = i + e }
      if (hdt[LV, k]) sub(/^\t+/, "", line)
      if (line == hdd[LV, k]) break
    }
  }
  hdn[LV] = 0
  return i
}
function btend(s, i,    n, c) {
  n = length(s)
  while (i <= n) { c = substr(s, i, 1); if (c == "\\") { i += 2; continue } if (c == "`") return i; i++ }
  return n + 1
}
# i is just after an opening double quote: the index after the closing one.
function dqend(s, i,    n, c) {
  n = length(s)
  while (i <= n) {
    c = substr(s, i, 1)
    if (c == "\\") { i += 2; continue }
    if (c == "\"") return i + 1
    if (c == "$" && substr(s, i + 1, 1) == "(") { i = findclose(s, i + 2) + 1; continue }
    if (c == "`") { i = btend(s, i + 1) + 1; continue }
    i++
  }
  return n + 1
}
# i is just after "$(": the index of the matching ")".
function findclose(s, i,    n, c, depth, j) {
  n = length(s); depth = 1; LV++; hdn[LV] = 0
  while (i <= n) {
    c = substr(s, i, 1)
    if (c == "\\") { i += 2; continue }
    if (c == "'") { j = index(substr(s, i + 1), "'"); i = (j ? i + j + 1 : n + 1); continue }
    if (c == "\"") { i = dqend(s, i + 1); continue }
    if (c == "`") { i = btend(s, i + 1) + 1; continue }
    if (substr(s, i, 2) == "<<" && substr(s, i, 3) != "<<<") { i = readhd(s, i + 2); continue }
    if (c == "\n") { i++; if (hdn[LV]) i = skiphd(s, i); continue }
    if (c == "(") depth++
    else if (c == ")") { depth--; if (depth == 0) { LV--; return i } }
    i++
  }
  LV--
  return n + 1
}
function addw(seg, w) { gsub(/\n/, "\036", w); return seg == "" ? w : seg "\037" w }
function tok(s,    n, i, c, k, w, hw, seg, j, inner) {
  LV++; hdn[LV] = 0
  n = length(s); i = 1; w = ""; hw = 0; seg = ""
  while (i <= n) {
    c = substr(s, i, 1)
    if (c == "\\") { if (substr(s, i + 1, 1) != "\n") { w = w substr(s, i + 1, 1); hw = 1 } i += 2; continue }
    if (c == "'") {
      j = index(substr(s, i + 1), "'"); if (!j) j = n - i + 1
      w = w substr(s, i + 1, j - 1); hw = 1; i = i + j + 1; continue
    }
    if (c == "\"") {
      i++; hw = 1
      while (i <= n) {
        j = match(substr(s, i), /[\\"$`]/)
        if (!j) { w = w substr(s, i); i = n + 1; break }
        w = w substr(s, i, j - 1); i = i + j - 1
        c = substr(s, i, 1)
        if (c == "\"") { i++; break }
        if (c == "\\") { k = substr(s, i + 1, 1); if (k ~ /[$`"\\]/) w = w k; else if (k != "\n") w = w c k; i += 2; continue }
        if (c == "$" && substr(s, i + 1, 1) == "(") { j = findclose(s, i + 2); inner = substr(s, i + 2, j - i - 2); tok(inner); w = w "$(" inner ")"; i = j + 1; continue }
        if (c == "`") { j = btend(s, i + 1); inner = substr(s, i + 1, j - i - 1); tok(inner); w = w "`" inner "`"; i = j + 1; continue }
        w = w c; i++
      }
      continue
    }
    if (c == "$" && substr(s, i + 1, 1) == "(") { j = findclose(s, i + 2); inner = substr(s, i + 2, j - i - 2); tok(inner); w = w "$(" inner ")"; hw = 1; i = j + 1; continue }
    if (c == "`") { j = btend(s, i + 1); inner = substr(s, i + 1, j - i - 1); tok(inner); w = w "`" inner "`"; hw = 1; i = j + 1; continue }
    if (c == "#" && !hw) { while (i <= n && substr(s, i, 1) != "\n") i++; continue }
    if (substr(s, i, 2) == "<<" && substr(s, i, 3) != "<<<") {
      if (hw) { seg = addw(seg, w); w = ""; hw = 0 }
      i = readhd(s, i + 2); continue
    }
    if ((c == ">" || c == "<") && substr(s, i + 1, 1) == "&") { w = w c "&"; hw = 1; i += 2; continue }
    if (c == " " || c == "\t" || c == "\r") { if (hw) { seg = addw(seg, w); w = ""; hw = 0 } i++; continue }
    if (c == "\n" || c == ";" || c == "&" || c == "|" || c == "(" || c == ")") {
      if (hw) { seg = addw(seg, w); w = ""; hw = 0 }
      if (seg != "") print seg
      seg = ""; i++
      if (c == "\n" && hdn[LV]) i = skiphd(s, i)
      continue
    }
    w = w c; hw = 1; i++
  }
  if (hw) seg = addw(seg, w)
  if (seg != "") print seg
  LV--
}
{ s = s (NR > 1 ? "\n" : "") $0 }
END { LV = 0; tok(s) }
EOF

CWD="$PWD"
HOME_DIR="${HOME:-/nonexistent}"

refuse() { # reason, the command it is in
  local seg="${2//$'\n'/ }"
  printf 'host-guard (scripts/hooks/host-guard.sh): refused: %s\n  command: %s\n' "$1" "${seg:0:200}" >&2
  exit 2
}

GO_HINT='Go builds, tests and formats only in containers (AGENTS.md, "Run things in containers"): scripts/go-test.sh [go test arguments].'
NODE_HINT='Node runs only in containers (AGENTS.md, "Run things in containers"): the dashboard check image (web/dashboard/Dockerfile), scripts/runtime-e2e.sh, scripts/e2e.sh.'
PRUNE_HINT='a global prune removes what is not Lem'"'"'s (AGENTS.md, "Run things in containers"): scripts/e2e-clean.sh --mine|--stale prunes only what carries the org.lem.harness label and the lem builder.'
MOUNT_HINT='no bind mount of $HOME or ~/.lem (AGENTS.md, "Run things in containers"): get files into a container through the build context or a tar stream.'

# norm PATH: absolute, without . and .. and repeated or trailing slashes.
norm() {
  local p="$1" part out=()
  [[ "$p" == /* ]] || p="$CWD/$p"
  local IFS=/
  for part in $p; do
    case "$part" in
      '' | .) ;;
      ..) [ ${#out[@]} -gt 0 ] && unset 'out[${#out[@]}-1]' ;;
      *) out+=("$part") ;;
    esac
  done
  printf '/%s' "${out[*]}"
}

# bad_source SRC: true when a bind mount of SRC exposes $HOME or ~/.lem.
bad_source() {
  local s="$1" h p
  case "$s" in
    '~' | '~/'*) s="$HOME_DIR${s#\~}" ;;
  esac
  s="${s//\$\{HOME\}/$HOME_DIR}"
  s="${s//\$HOME/$HOME_DIR}"
  s="${s//\$\{PWD\}/$CWD}"
  s="${s//\$PWD/$CWD}"
  s="${s//\$(pwd)/$CWD}"
  s="${s//\`pwd\`/$CWD}"
  # Another variable: what it holds is not known here; let it pass.
  [[ "$s" == *'$'* || "$s" == *'`'* ]] && return 1
  h="$(norm "$HOME_DIR")"
  p="$(norm "$s")"
  [ "$p" = / ] && return 0
  [ "$p" = "$h" ] || [[ "$h" == "$p"/* ]] || [ "$p" = "$h/.lem" ] || [[ "$p" == "$h/.lem/"* ]]
}

# check_volume VALUE (of -v/--volume): SRC:DST[:opts]; a SRC without a / and
# not starting with ., ~ or $ names a volume, not a directory.
check_volume() {
  local v="$1" seg="$2" src
  [[ "$v" == *:* ]] || return 0
  src="${v%%:*}"
  [[ "$src" == */* || "$src" == .* || "$src" == '~'* || "$src" == '$'* ]] || return 0
  bad_source "$src" && refuse "bind mount of $src: $MOUNT_HINT" "$seg"
  return 0
}

# check_mount VALUE (of --mount): type=bind,source=...
check_mount() {
  local v="$1" seg="$2" kv typ='' src=''
  local IFS=,
  for kv in $v; do
    case "$kv" in
      type=*) typ="${kv#type=}" ;;
      source=* | src=*) src="${kv#*=}" ;;
    esac
  done
  [ "$typ" = bind ] && [ -n "$src" ] && bad_source "$src" && refuse "bind mount of $src: $MOUNT_HINT" "$seg"
  return 0
}

# scan_mounts SEGMENT WORDS...: every -v, --volume and --mount among WORDS.
scan_mounts() {
  local seg="$1" w
  shift
  while [ $# -gt 0 ]; do
    w="$1"
    shift
    case "$w" in
      -v | --volume) [ $# -gt 0 ] && { check_volume "$1" "$seg"; shift; } ;;
      --volume=*) check_volume "${w#--volume=}" "$seg" ;;
      -v=*) check_volume "${w#-v=}" "$seg" ;;
      -v?*) check_volume "${w#-v}" "$seg" ;;
      --mount) [ $# -gt 0 ] && { check_mount "$1" "$seg"; shift; } ;;
      --mount=*) check_mount "${w#--mount=}" "$seg" ;;
    esac
  done
}

# has_lem_filter WORDS...: a --filter label=org.lem.harness... among WORDS.
has_lem_filter() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --filter) [[ "${2:-}" == label=org.lem.harness* ]] && return 0 ;;
      --filter=label=org.lem.harness*) return 0 ;;
    esac
    shift
  done
  return 1
}

has_lem_builder() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --builder) [ "${2:-}" = lem ] && return 0 ;;
      --builder=lem) return 0 ;;
    esac
    shift
  done
  return 1
}

check_docker() { # SEGMENT WORDS... (after "docker")
  local seg="$1"
  shift
  # Global options before the subcommand.
  while [ $# -gt 0 ]; do
    case "$1" in
      --config | -c | --context | -H | --host | -l | --log-level | --tlscacert | --tlscert | --tlskey) shift 2 ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || return 0
  local sub="$1" next="${2:-}"
  shift
  case "$sub" in
    system | image | container | volume | network)
      if [ "$next" = prune ]; then
        has_lem_filter "$@" || refuse "docker $sub prune without --filter label=org.lem.harness: $PRUNE_HINT" "$seg"
      elif [ "$sub" = container ] && { [ "$next" = run ] || [ "$next" = create ]; }; then
        scan_mounts "$seg" "$@"
      fi
      ;;
    builder | buildx)
      if [ "$next" = prune ]; then
        has_lem_filter "$@" || has_lem_builder "$@" || refuse "docker $sub prune of a builder not Lem's: $PRUNE_HINT" "$seg"
      fi
      ;;
    run | create | compose) scan_mounts "$seg" "$@" ;;
  esac
  return 0
}

check_command() { # COMMAND-LINE DEPTH
  local line
  [ "${2:-0}" -gt 6 ] && return 0
  while IFS= read -r line; do
    local -a words=()
    IFS=$'\037' read -r -a words <<<"$line"
    local k
    for k in "${!words[@]}"; do words[k]="${words[k]//$'\036'/$'\n'}"; done
    check_words "${2:-0}" "${line//$'\037'/ }" "${words[@]}"
  done < <(printf '%s' "$1" | awk "$TOK_AWK")
  return 0
}

check_words() { # DEPTH SEGMENT WORDS...
  local depth="$1" seg="$2"
  shift 2
  # Assignments, redirections and keywords before the program.
  while [ $# -gt 0 ]; do
    case "$1" in
      [A-Za-z_]*=*) [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*\+?= ]] || break; shift ;;
      '>' | '>>' | '<' | [0-9]'>' | [0-9]'>>' | '&>' | '&>>' | '>|') shift 2 ;;
      [0-9]'>'* | '>'* | '<'* | '&>'*) shift ;;
      if | then | else | elif | do | while | until | '!' | '{' | '}' | time | nohup | exec | builtin | setsid | unbuffer | coproc) shift ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || return 0
  local prog="${1##*/}"
  shift
  case "$prog" in
    sudo | doas)
      while [ $# -gt 0 ]; do
        case "$1" in
          -u | -g | -h | -p | -C | -D | -r | -t | -U | -T | -R) shift 2 ;;
          --) shift; break ;;
          -*) shift ;;
          *) break ;;
        esac
      done
      check_words "$depth" "$seg" "$@"
      ;;
    env)
      while [ $# -gt 0 ]; do
        case "$1" in
          -u | -C | --unset | --chdir) shift 2 ;;
          -S | --split-string) check_command "${2:-}" $((depth + 1)); return 0 ;;
          --split-string=*) check_command "${1#*=}" $((depth + 1)); return 0 ;;
          --) shift; break ;;
          -*) shift ;;
          [A-Za-z_]*=*) shift ;;
          *) break ;;
        esac
      done
      check_words "$depth" "$seg" "$@"
      ;;
    nice | ionice | stdbuf | chrt | taskset)
      while [ $# -gt 0 ]; do
        case "$1" in
          -n | -c | -i | -o | -e | -p) shift 2 ;;
          -* | [0-9]*) shift ;;
          *) break ;;
        esac
      done
      check_words "$depth" "$seg" "$@"
      ;;
    timeout)
      while [ $# -gt 0 ]; do
        case "$1" in
          -s | -k | --signal | --kill-after) shift 2 ;;
          -*) shift ;;
          *) break ;;
        esac
      done
      [ $# -gt 0 ] && shift # the duration
      check_words "$depth" "$seg" "$@"
      ;;
    xargs | parallel)
      while [ $# -gt 0 ]; do
        case "$1" in
          -I | -L | -n | -P | -d | -E | -s | -a | -j) shift 2 ;;
          -*) shift ;;
          *) break ;;
        esac
      done
      check_words "$depth" "$seg" "$@"
      ;;
    command)
      case "${1:-}" in -v | -V) return 0 ;; -p) shift ;; esac
      check_words "$depth" "$seg" "$@"
      ;;
    bash | sh | dash | zsh | ksh | ash)
      local c=0
      while [ $# -gt 0 ]; do
        case "$1" in
          -o | +o | -O | +O | --rcfile | --init-file) shift 2 ;;
          -*c* ) [[ "$1" == --* ]] || c=1; shift ;;
          -* | +*) shift ;;
          *) [ "$c" = 1 ] && check_command "$1" $((depth + 1)); return 0 ;;
        esac
      done
      ;;
    eval) check_command "$*" $((depth + 1)) ;;
    find)
      while [ $# -gt 0 ]; do
        case "$1" in
          -exec | -execdir | -ok | -okdir)
            shift
            local -a sub=()
            while [ $# -gt 0 ] && [ "$1" != ';' ] && [ "$1" != '+' ]; do sub+=("$1"); shift; done
            [ ${#sub[@]} -gt 0 ] && check_words "$depth" "$seg" "${sub[@]}"
            ;;
        esac
        [ $# -gt 0 ] && shift
      done
      ;;
    go)
      while [ $# -gt 0 ]; do
        case "$1" in
          -C) shift 2 ;;
          -*) shift ;;
          *) break ;;
        esac
      done
      case "${1:-}" in
        build | test | vet | run | install | generate) refuse "go $1 on the host: $GO_HINT" "$seg" ;;
      esac
      ;;
    gofmt) refuse "gofmt on the host: $GO_HINT" "$seg" ;;
    node | nodejs | npm | npx | pnpm | pnpx | yarn | tsc | playwright)
      refuse "$prog on the host: $NODE_HINT" "$seg" ;;
    docker) check_docker "$seg" "$@" ;;
    docker-compose) scan_mounts "$seg" "$@" ;;
  esac
  return 0
}

if [ "${1:-}" = --command ]; then
  check_command "${2:-}" 0
  exit 0
fi

input="$(cat)"
cmd="$(printf '%s' "$input" | awk -v WANT=command "$JSON_AWK")"
cwd="$(printf '%s' "$input" | awk -v WANT=cwd "$JSON_AWK")"
[ -n "$cwd" ] && CWD="$cwd"
[ -n "$cmd" ] || exit 0
check_command "$cmd" 0
exit 0
