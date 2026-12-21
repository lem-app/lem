#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The host rules (AGENTS.md, "Run things in containers") as a Claude Code
# PreToolUse hook on Bash. It refuses, on the host: building, testing or
# running Go or Node; a global Docker prune (one without the org.lem.harness
# label filter or the lem builder); a bind mount of $HOME, a directory above
# it, or ~/.lem. It looks through ;, &&, |, subshells, $(...), bash -c, eval,
# env, sudo, xargs, find -exec and the like; quoted text and heredoc bodies
# are data.
#
# It catches the honest mistake; it is not a sandbox. A command hidden in a
# variable or a heredoc fed to a shell is not seen.
#
#   scripts/hooks/host-guard.sh                 hook input (JSON) on stdin
#   scripts/hooks/host-guard.sh --command CMD   check one command line (cwd: $PWD)
# Exit 0: allowed. Exit 2: refused, the reason on stderr.

set -uo pipefail

GUARD_NAME=host-guard
# shellcheck source=guard-lib.sh
. "${BASH_SOURCE[0]%/*}/guard-lib.sh" || {
  echo "${BASH_SOURCE[0]%/*}/guard-lib.sh is missing, so no Bash command can be checked: restore it yourself: ! git -C \"$(cd "${BASH_SOURCE[0]%/*}/../.." && pwd)\" checkout HEAD -- scripts/hooks" >&2
  exit 2
}

GO_HINT='Go builds, tests and formats only in containers (AGENTS.md, "Run things in containers"): scripts/go-test.sh [go test arguments].'
NODE_HINT='Node runs only in containers (AGENTS.md, "Run things in containers"): the dashboard check image (web/dashboard/Dockerfile), scripts/runtime-e2e.sh, scripts/e2e.sh.'
PRUNE_HINT='a global prune removes what is not Lem'"'"'s (AGENTS.md, "Run things in containers"): scripts/e2e-clean.sh --mine|--stale prunes only what carries the org.lem.harness label and the lem builder.'
MOUNT_HINT='no bind mount of $HOME or ~/.lem (AGENTS.md, "Run things in containers"): get files into a container through the build context or a tar stream.'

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

# A SRC without a / and not starting with ., ~ or $ names a volume.
check_volume() {
  local v="$1" seg="$2" src
  [[ "$v" == *:* ]] || return 0
  src="${v%%:*}"
  [[ "$src" == */* || "$src" == .* || "$src" == '~'* || "$src" == '$'* ]] || return 0
  bad_source "$src" && refuse "bind mount of $src: $MOUNT_HINT" "$seg"
  return 0
}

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
  while [ $# -gt 0 ]; do
    case "$1" in
      --config | -c | --context | -H | --host | -l | --log-level | --tlscacert | --tlscert | --tlskey) shift 2 || shift ;;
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

# The programs this hook refuses; guard-lib.sh has looked through the wrappers.
guard_check() { # DEPTH SEGMENT PROGRAM ARGS...
  local seg="$2" prog="${3##*/}"
  shift 3
  case "$prog" in
    go)
      while [ $# -gt 0 ]; do
        case "$1" in
          -C) shift 2 || shift ;;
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

guard_main "$@"
