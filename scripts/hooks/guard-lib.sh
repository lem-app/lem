#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The command-line reading shared by the PreToolUse hooks on Bash
# (host-guard.sh, pipeline-guard.sh). Sourced, not run.
#
# It splits a command line into simple commands, looking through ;, &&, |,
# subshells, $(...), bash -c, eval, env, sudo, xargs, find -exec and the like;
# quoted text and heredoc bodies are data. For each simple command left it
# calls the hook's own guard_check DEPTH SEGMENT PROGRAM-WORD ARGS..., with the
# assignments written before it (FOO=1 cmd, env FOO=1 cmd) in GUARD_ASSIGN.
# The hook sets GUARD_NAME and calls guard_main "$@".
#
# It catches the honest mistake; it is not a sandbox. A command hidden in a
# variable or a heredoc fed to a shell is not seen.

# mawk and gawk: a host may have no jq. Both programs read the input as one
# record and index it as an array of characters, so that their time is linear
# in its length: a command line can carry hundreds of kilobytes of heredoc.
read -r -d '' JSON_AWK <<'EOF'
BEGIN { RS = "\001" }
function hexval(h,   i, v, c) {
  v = 0
  for (i = 1; i <= 4; i++) { c = index("0123456789abcdef", tolower(substr(h, i, 1))); v = v * 16 + (c ? c - 1 : 0) }
  return v
}
{ S = S (NR > 1 ? RS : "") $0 }
END {
  n = split(S, C, ""); i = 1; d = 0; key[0] = ""
  while (i <= n) {
    c = C[i]
    if (c == "{" || c == "[") { d++; key[d] = ""; i++; continue }
    if (c == "}" || c == "]") { if (--d == 0) closed = 1; i++; continue }
    if (c != "\"") { i++; continue }
    # The string's pieces, joined only for a key: a long value built by
    # appending would cost its length at every escape.
    np = 0; i++
    while (i <= n) {
      j = i
      while (j <= n && C[j] != "\"" && C[j] != "\\") j++
      if (j > i) P[++np] = substr(S, i, j - i)
      i = j
      if (i > n) break
      if (C[i] == "\"") { i++; break }
      e = C[i + 1]; i += 2
      if (e == "n") P[++np] = "\n"
      else if (e == "t") P[++np] = "\t"
      else if (e == "r") P[++np] = "\r"
      else if (e == "b" || e == "f") P[++np] = " "
      else if (e == "u") { u = hexval(substr(S, i, 4)); i += 4; P[++np] = (u > 0 && u < 128 ? sprintf("%c", u) : "?") }
      else P[++np] = e
    }
    j = i
    while (j <= n && C[j] ~ /[ \t\r\n]/) j++
    if (C[j] == ":") { v = ""; for (k = 1; k <= np; k++) v = v P[k]; key[d] = v; i = j + 1; continue }
    if ((WANT == "command" && d == 2 && key[1] == "tool_input" && key[2] == "command") ||
        (WANT == "cwd" && d == 1 && key[1] == "cwd")) { nv = np; for (k = 1; k <= np; k++) V[k] = P[k] }
  }
  # Input cut short has no end mark: the start of a command is no command.
  if (!closed) exit
  for (k = 1; k <= nv; k++) printf "%s", V[k]
  printf "\035"
}
EOF

# Prints one simple command per line, its words separated by \037 (a newline
# inside a word is \036); $(...) and backquotes give commands of their own. A
# line of \034( or \034) is where a subshell starts or ends.
# S is the input, C its characters, E the end of the part being read.
read -r -d '' TOK_AWK <<'EOF'
BEGIN { RS = "\001"; n = split("\\ ' \" $ ` # < > ; & | ( )", sp, " "); for (k = 1; k <= n; k++) SP[sp[k]] = 1; SP[" "] = SP["\t"] = SP["\r"] = SP["\n"] = 1 }
function readhd(i,    strip, d, c, q, j) {
  strip = 0
  if (C[i] == "-") { strip = 1; i++ }
  while (i <= E && (C[i] == " " || C[i] == "\t")) i++
  d = ""
  while (i <= E) {
    c = C[i]
    if (c == "'" || c == "\"") { q = c; i++; j = i; while (i <= E && C[i] != q) i++; d = d substr(S, j, i - j); i++; continue }
    if (c == "\\") { d = d C[i + 1]; i += 2; continue }
    if (c ~ /[ \t\n;&|<>()]/) break
    d = d c; i++
  }
  hdn[LV]++; hdd[LV, hdn[LV]] = d; hdt[LV, hdn[LV]] = strip
  return i
}
# i is just after a newline: skip the pending heredocs' bodies.
function skiphd(i,    k, e, line) {
  for (k = 1; k <= hdn[LV]; k++) {
    while (i <= E) {
      e = i
      while (e <= E && C[e] != "\n") e++
      line = substr(S, i, e - i); i = e + 1
      if (hdt[LV, k]) sub(/^\t+/, "", line)
      if (line == hdd[LV, k]) break
    }
  }
  hdn[LV] = 0
  return i
}
function btend(i,    c) {
  while (i <= E) { c = C[i]; if (c == "\\") { i += 2; continue } if (c == "`") return i; i++ }
  return E + 1
}
function sqend(i) { # i is just after an opening single quote: the closing one's index
  while (i <= E && C[i] != "'") i++
  return i
}
# i is just after an opening double quote: the index after the closing one.
function dqend(i,    c) {
  while (i <= E) {
    c = C[i]
    if (c == "\\") { i += 2; continue }
    if (c == "\"") return i + 1
    if (c == "$" && C[i + 1] == "(") { i = findclose(i + 2) + 1; continue }
    if (c == "`") { i = btend(i + 1) + 1; continue }
    i++
  }
  return E + 1
}
# i is just after "$(": the index of the matching ")".
function findclose(i,    c, depth) {
  depth = 1; LV++; hdn[LV] = 0
  while (i <= E) {
    c = C[i]
    if (c == "\\") { i += 2; continue }
    if (c == "'") { i = sqend(i + 1) + 1; continue }
    if (c == "\"") { i = dqend(i + 1); continue }
    if (c == "`") { i = btend(i + 1) + 1; continue }
    if (c == "<" && C[i + 1] == "<" && C[i + 2] != "<") { i = readhd(i + 2); continue }
    if (c == "\n") { i++; if (hdn[LV]) i = skiphd(i); continue }
    if (c == "(") depth++
    else if (c == ")") { depth--; if (depth == 0) { LV--; return i } }
    i++
  }
  LV--
  return E + 1
}
# A command's words are kept in an array and printed once it ends: joining them
# into one string as they come costs the length so far for every word.
function addw(d, w) { gsub(/\n/, "\036", w); SN[d]++; SW[d, SN[d]] = w }
function flush(d,    k) {
  if (!SN[d]) return
  for (k = 1; k <= SN[d]; k++) { printf "%s%s", (k > 1 ? "\037" : ""), SW[d, k]; delete SW[d, k] }
  printf "\n"; SN[d] = 0
}
function sub1(a, b) { print "\034("; tok(a, b); print "\034)" }
# Reads S from a to b as a command line of its own.
function tok(a, b,    oldE, i, c, k, w, hw, d, j) {
  oldE = E; E = b
  LV++; hdn[LV] = 0
  d = ++TD; SN[d] = 0
  i = a; w = ""; hw = 0
  while (i <= E) {
    c = C[i]
    if (c == "\\") { if (C[i + 1] != "\n") { w = w C[i + 1]; hw = 1 } i += 2; continue }
    if (c == "'") { j = sqend(i + 1); w = w substr(S, i + 1, j - i - 1); hw = 1; i = j + 1; continue }
    if (c == "\"") {
      i++; hw = 1
      while (i <= E) {
        j = i
        while (j <= E && C[j] != "\\" && C[j] != "\"" && C[j] != "$" && C[j] != "`") j++
        if (j > i) w = w substr(S, i, j - i)
        i = j
        if (i > E) break
        c = C[i]
        if (c == "\"") { i++; break }
        if (c == "\\") { k = C[i + 1]; if (k ~ /[$`"\\]/) w = w k; else if (k != "\n") w = w c k; i += 2; continue }
        if (c == "$" && C[i + 1] == "(") { j = findclose(i + 2); sub1(i + 2, j - 1); w = w substr(S, i, j - i + 1); i = j + 1; continue }
        if (c == "`") { j = btend(i + 1); sub1(i + 1, j - 1); w = w substr(S, i, j - i + 1); i = j + 1; continue }
        w = w c; i++
      }
      continue
    }
    if (c == "$" && C[i + 1] == "(") { j = findclose(i + 2); sub1(i + 2, j - 1); w = w substr(S, i, j - i + 1); hw = 1; i = j + 1; continue }
    if (c == "`") { j = btend(i + 1); sub1(i + 1, j - 1); w = w substr(S, i, j - i + 1); hw = 1; i = j + 1; continue }
    if (c == "#" && !hw) { while (i <= E && C[i] != "\n") i++; continue }
    if (c == "<" && C[i + 1] == "<" && C[i + 2] != "<") {
      if (hw) { addw(d, w); w = ""; hw = 0 }
      i = readhd(i + 2); continue
    }
    if ((c == ">" || c == "<") && C[i + 1] == "&") { w = w c "&"; hw = 1; i += 2; continue }
    if (c == " " || c == "\t" || c == "\r") { if (hw) { addw(d, w); w = ""; hw = 0 } i++; continue }
    if (c == "\n" || c == ";" || c == "&" || c == "|" || c == "(" || c == ")") {
      if (hw) { addw(d, w); w = ""; hw = 0 }
      flush(d); i++
      if (c == "(" || c == ")") print "\034" c
      if (c == "\n" && hdn[LV]) i = skiphd(i)
      continue
    }
    # A run of plain characters at once: one at a time costs the word's length each.
    j = i + 1
    while (j <= E && !(C[j] in SP)) j++
    w = w substr(S, i, j - i); hw = 1; i = j
  }
  if (hw) addw(d, w)
  flush(d)
  TD--
  LV--
  E = oldE
}
{ S = S (NR > 1 ? RS : "") $0 }
END { LV = 0; N = split(S, C, ""); E = N; tok(1, N); print "\035" }
EOF

CWD="$PWD"
HOME_DIR="${HOME:-/nonexistent}"
# The whole command line, for a rule that reads beyond one command.
GUARD_LINE=""
GUARD_ASSIGN=()
# Those that hold for the rest of the line.
GUARD_VARS=()

refuse() { # reason, the command it is in
  local seg="${2//$'\n'/ }"
  printf '%s (scripts/hooks/%s.sh): refused: %s\n  command: %s\n' "$GUARD_NAME" "$GUARD_NAME" "$1" "${seg:0:200}" >&2
  exit 2
}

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

# A path as given (relative to DIR), made absolute.
abs() { local d="$CWD"; CWD="$2"; norm "$1"; CWD="$d"; }

# The directory a command on the line runs in: LINE_DIR follows a cd earlier on
# it, and is empty where that leads somewhere the line does not say; LINE_OLD
# is the one before it. guard_shell: a shell of its own starts, or ends, and a
# cd in it does not outlive it.
LINE_DIR=.
LINE_OLD=
LINE_DIRS=()
LINE_PUSHED=()
guard_shell() {
  if [ "$1" = open ]; then LINE_DIRS+=("$LINE_OLD" "$LINE_DIR")
  elif [ ${#LINE_DIRS[@]} -gt 0 ]; then LINE_DIR="${LINE_DIRS[-1]}" LINE_OLD="${LINE_DIRS[-2]}"; unset 'LINE_DIRS[-1]' 'LINE_DIRS[-1]'
  fi
}
# A path in REPLY with ~, the checkout's root as git tells it, and the
# variables set on the line, or in this hook's environment, put in; fails for
# one that holds more than that.
line_path() {
  local re='^(.*)\$(\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(.*)$' top='$(git rev-parse --show-toplevel)' n v a i
  REPLY="$1"
  case "$REPLY" in "~" | "~/"*) REPLY="$HOME_DIR${REPLY#\~}" ;; esac
  for ((i = 0; i < 9; i++)); do
    [[ "$REPLY" =~ $re ]] || break
    n="${BASH_REMATCH[3]}${BASH_REMATCH[4]}" v=""
    case "$n" in
      # The line's own: this hook's are of another place.
      PWD) [ -z "$LINE_DIR" ] || v="$(line_abs .)" ;;
      OLDPWD) v="$LINE_OLD" ;;
      [A-Z]*) v="${!n-}" ;;
    esac
    for a in "${GUARD_VARS[@]}"; do [[ "$a" != "$n="* ]] || v="${a#*=}"; done
    [ -n "$v" ] || return 1
    REPLY="${BASH_REMATCH[1]}$v${BASH_REMATCH[5]}"
  done
  if [[ "$REPLY" == "$top"* ]] && [ -n "$LINE_DIR" ]; then
    v="$(line_abs .)"
    while [ -n "$v" ] && [ ! -e "$v/.git" ]; do v="${v%/*}"; done
    [ -n "$v" ] || return 1
    REPLY="$v${REPLY#"$top"}"
  fi
  [[ "$REPLY" != *[\$\`]* ]]
}
line_abs() { if [ "$LINE_DIR" = . ]; then norm "$1"; else abs "$1" "$LINE_DIR"; fi; }
line_cd() {
  local from="$LINE_DIR"
  [ -z "$from" ] || from="$(line_abs .)"
  if [ "$1" = - ]; then LINE_DIR="$LINE_OLD"
  elif ! line_path "$1"; then LINE_DIR=
  elif [[ "$REPLY" == /* ]]; then LINE_DIR="$(abs "$REPLY" /)"
  elif [ -n "$LINE_DIR" ]; then LINE_DIR="$(line_abs "$REPLY")"
  fi
  LINE_OLD="$from"
}
line_follow() { # PROGRAM ARGS...
  local prog="$1"
  shift
  case "$prog" in
    export | declare | readonly) GUARD_VARS+=("$@") ;;
    cd | pushd)
      [ "${1:-}" != -- ] || shift
      [ "$prog" = cd ] || LINE_PUSHED+=("$LINE_DIR")
      [ $# = 0 ] || [[ "$1" == -?* ]] || line_cd "$1" ;;
    popd)
      if [ ${#LINE_PUSHED[@]} -gt 0 ]; then LINE_DIR="${LINE_PUSHED[-1]}"; unset 'LINE_PUSHED[-1]'; fi ;;
  esac
}

# The reader failed (awk missing, or killed): exit 1, neither allowed (0) nor
# refused (2), so that the hook's onFailure decides, and says so.
guard_broken() {
  printf '%s (scripts/hooks/%s.sh): cannot read this command: %s\n' "$GUARD_NAME" "$GUARD_NAME" "$1" >&2
  exit 1
}

check_command() { # COMMAND-LINE DEPTH
  local line out
  [ "${2:-0}" -gt 6 ] && return 0
  # The reader's last line marks that it read to the end.
  out="$(printf '%s' "$1" | awk "$TOK_AWK")" || guard_broken "awk failed or is missing"
  [[ "$out" == *$'\035' ]] || guard_broken "awk stopped before the end"
  out="${out%$'\035'}"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    case "$line" in $'\034('*) guard_shell open; continue ;; $'\034)'*) guard_shell close; continue ;; esac
    local -a words=()
    IFS=$'\037' read -r -a words <<<"$line"
    local k
    for k in "${!words[@]}"; do words[k]="${words[k]//$'\036'/$'\n'}"; done
    GUARD_ASSIGN=()
    # The segment shown in a refusal: its head only, since replacing in the
    # whole of a long line costs its length for every word.
    local shown="${line:0:400}"
    check_words "${2:-0}" "${shown//$'\037'/ }" "${words[@]}"
  done <<<"$out"
  return 0
}

check_words() { # DEPTH SEGMENT WORDS...
  local depth="$1" seg="$2"
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      [A-Za-z_]*=*) [[ "$1" =~ ^[A-Za-z_][A-Za-z0-9_]*\+?= ]] || break; GUARD_ASSIGN+=("$1"); shift ;;
      '>' | '>>' | '<' | [0-9]'>' | [0-9]'>>' | '&>' | '&>>' | '>|') shift 2 || shift ;;
      [0-9]'>'* | '>'* | '<'* | '&>'*) shift ;;
      if | then | else | elif | do | while | until | '!' | '{' | '}' | time | nohup | exec | builtin | setsid | unbuffer | coproc) shift ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || { GUARD_VARS+=("${GUARD_ASSIGN[@]}"); return 0; }
  # GUARD_WORD: the program as typed, its path with it.
  local prog="${1##*/}"
  GUARD_WORD="$1"
  shift
  case "$prog" in
    sudo | doas)
      while [ $# -gt 0 ]; do
        case "$1" in
          -u | -g | -h | -p | -C | -D | -r | -t | -U | -T | -R) shift 2 || shift ;;
          --) shift; break ;;
          -*) shift ;;
          *) break ;;
        esac
      done
      check_words "$depth" "$seg" "$@"
      ;;
    env)
      local chdir=""
      while [ $# -gt 0 ]; do
        case "$1" in
          -C | --chdir) chdir="${2:-}"; shift 2 || shift ;;
          --chdir=*) chdir="${1#*=}"; shift ;;
          -u | --unset) shift 2 || shift ;;
          -S | --split-string) check_command "${2:-}" $((depth + 1)); return 0 ;;
          --split-string=*) check_command "${1#*=}" $((depth + 1)); return 0 ;;
          --) shift; break ;;
          -*) shift ;;
          [A-Za-z_]*=*) GUARD_ASSIGN+=("$1"); shift ;;
          *) break ;;
        esac
      done
      guard_shell open
      [ -z "$chdir" ] || line_cd "$chdir"
      check_words "$depth" "$seg" "$@"
      guard_shell close
      ;;
    nice | ionice | stdbuf | chrt | taskset)
      while [ $# -gt 0 ]; do
        case "$1" in
          -n | -c | -i | -o | -e | -p) shift 2 || shift ;;
          -* | [0-9]*) shift ;;
          *) break ;;
        esac
      done
      check_words "$depth" "$seg" "$@"
      ;;
    timeout)
      while [ $# -gt 0 ]; do
        case "$1" in
          -s | -k | --signal | --kill-after) shift 2 || shift ;;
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
          -I | -L | -n | -P | -d | -E | -s | -a | -j) shift 2 || shift ;;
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
      local c=0 reads=0
      while [ $# -gt 0 ]; do
        case "$1" in
          -o | +o | -O | +O | --rcfile | --init-file) shift 2 || shift ;;
          -n) reads=1; shift ;;
          -*c* ) [[ "$1" == --* ]] || c=1; shift ;;
          -* | +*) shift ;;
          # A script's path: the script is the command, for a hook that sets
          # GUARD_SCRIPTS (host-guard.sh lets it pass, as it always has).
          *)
            if [ "$c" = 1 ]; then
              # What is written before it (W=... bash -c ...) holds in it alone.
              local -a vars=("${GUARD_VARS[@]}")
              GUARD_VARS+=("${GUARD_ASSIGN[@]}")
              guard_shell open; check_command "$1" $((depth + 1)); guard_shell close
              GUARD_VARS=("${vars[@]}")
            # bash -n reads the script and runs nothing.
            elif [ "${GUARD_SCRIPTS:-0}" = 1 ] && [ "$reads" = 0 ]; then check_words "$depth" "$seg" "$@"
            fi
            return 0 ;;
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
    *)
      line_follow "$prog" "$@"
      guard_check "$depth" "$seg" "$prog" "$@"
      ;;
  esac
  return 0
}

# --command CMD checks one command line (cwd: $PWD); otherwise the hook's
# input (JSON) is on stdin, the command at tool_input.command, the working
# directory at cwd. Exit 0: allowed. Exit 2: refused, the reason on stderr.
guard_main() {
  if [ "${1:-}" = --command ]; then
    GUARD_LINE="${2:-}"
    check_command "${2:-}" 0
    exit 0
  fi
  local input cmd cwd
  # cat reads the open descriptor; bash's $(<file) opens /dev/stdin by its path,
  # which fails where the input is a socket. A missing cat fails here too: it
  # never reads as an empty command, which would be allowed.
  input="$(cat)" || guard_broken "the hook's input could not be read"
  cmd="$(printf '%s' "$input" | awk -v WANT=command "$JSON_AWK")" || guard_broken "awk failed or is missing"
  [[ "$cmd" == *$'\035' ]] || guard_broken "the hook's input, or awk, stopped before the end"
  cmd="${cmd%$'\035'}"
  cwd="$(printf '%s' "$input" | awk -v WANT=cwd "$JSON_AWK")" || guard_broken "awk failed or is missing"
  [[ "$cwd" == *$'\035' ]] || guard_broken "awk stopped before the end"
  cwd="${cwd%$'\035'}"
  [ -n "$cwd" ] && CWD="$cwd"
  # The hook is asked about a command: none is input that never came.
  [ -n "$cmd" ] || guard_broken "the hook's input holds no command"
  GUARD_LINE="$cmd"
  check_command "$cmd" 0
  exit 0
}
