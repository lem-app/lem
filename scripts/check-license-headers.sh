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
# Verify every tracked source file carries the SPDX license header that
# CLAUDE.md mandates ("License Headers (Required for All New Files)").
#
# Usage:
#   ./scripts/check-license-headers.sh
#
# Exits 0 when every checked file has the header, 1 otherwise. In GitHub
# Actions it also emits ::error annotations so offending files are flagged
# inline on the pull request diff.
# ---------------------------------------------------------------------------

set -euo pipefail

# Run from the repository root regardless of where the script was invoked.
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

readonly SPDX_TAG='SPDX-License-Identifier: AGPL-3.0-or-later'

# How many leading lines to scan. Generous enough to allow a shebang, a
# coding declaration, or a short banner comment above the SPDX line.
readonly HEADER_SCAN_LINES=20

# Source extensions that require a header, per CLAUDE.md.
readonly -a SOURCE_GLOBS=('*.py' '*.ts' '*.tsx' '*.js' '*.jsx' '*.go')

# --- Exclusions: generated / vendored trees --------------------------------
# `git ls-files` already skips anything gitignored (node_modules/, dist/,
# .venv/ are all gitignored here), so these are belt-and-braces: they keep the
# script honest if it is ever pointed at a dirty tree or those paths get
# accidentally tracked.
readonly -a EXCLUDE_DIRS=(
  'node_modules'
  'dist'
  'build'
  '.venv'
  '__pycache__'
)

# --- Exclusions: build/tooling configuration -------------------------------
# CLAUDE.md, "Configuration Files": config files generally do NOT need license
# headers. These are tool configuration, not product source.
# This is a category exemption, not an allowlist of mistakes.
readonly -a EXCLUDE_FILE_GLOBS=(
  '*.config.js'
  '*.config.cjs'
  '*.config.mjs'
  '*.config.ts'
  '*.config.mts'
)

# --- Allowlist: pre-existing violations ------------------------------------
# Real source files that are missing the header, grandfathered in. NEW files
# without a header still fail. Every entry here is a bug to be fixed, not a
# permanent exemption: remove the line as soon as the header is added. Empty.
readonly -a ALLOWLIST=()

# Emit a GitHub Actions annotation when running in CI, otherwise stay quiet.
annotate_error() {
  local file="$1" title="${2:-Missing license header}" msg="${3:-"$1 is missing '$SPDX_TAG'"}"
  if [[ -n "${GITHUB_ACTIONS:-}" ]]; then
    printf '::error file=%s,line=1,title=%s::%s\n' "$file" "$title" "$msg"
  fi
}

# True when $1 lives under any excluded directory, at any depth.
is_excluded_dir() {
  local path="$1" dir
  for dir in "${EXCLUDE_DIRS[@]}"; do
    case "$path" in
      "$dir"/* | */"$dir"/*) return 0 ;;
    esac
  done
  return 1
}

# True when $1 matches an excluded (config-file) glob.
is_excluded_file() {
  local path="$1" glob
  for glob in "${EXCLUDE_FILE_GLOBS[@]}"; do
    # shellcheck disable=SC2254  # $glob is intentionally a pattern here.
    case "$path" in
      $glob) return 0 ;;
    esac
  done
  return 1
}

# True when $1 is grandfathered in.
is_allowlisted() {
  local path="$1" entry
  for entry in "${ALLOWLIST[@]}"; do
    [[ "$path" == "$entry" ]] && return 0
  done
  return 1
}

# True when $1 carries the SPDX tag in its first $HEADER_SCAN_LINES lines.
has_header() {
  head -n "$HEADER_SCAN_LINES" -- "$1" 2>/dev/null | grep -qF -- "$SPDX_TAG"
}

# --- Exemption: files derived from BitBang (MIT) ----------------------------
# Lem is a fork of BitBang. These files are derived from it, keep its MIT
# licence (THIRD_PARTY_NOTICES.md) and must NOT gain an AGPL header. A file
# not listed here is Lem's and needs the header.
readonly -a BITBANG_DERIVED=(
  'internal/control/web/connection.js'
  'internal/control/web/device-shim.js'
  'internal/control/web/label-sw.js'
  'internal/control/web/runtime-common.js'
  'internal/control/web/ws-shim.js'
  'internal/engine/auth/pin.go'
  'internal/engine/auth/pin_test.go'
  'internal/engine/bytestream/bytestream.go'
  'internal/engine/bytestream/bytestream_test.go'
  'internal/engine/protocol/swsp.go'
  'internal/engine/protocol/swsp_test.go'
  'internal/engine/session/access_test.go'
  'internal/engine/session/control.go'
  'internal/engine/session/flow.go'
  'internal/engine/session/flow_test.go'
  'internal/engine/session/session.go'
  'internal/engine/session/session_test.go'
  'internal/engine/session/video.go'
  'internal/engine/streamtype/shell.go'
  'internal/engine/streamtype/shell_lifecycle_test.go'
  'internal/engine/streamtype/shell_mirror_test.go'
  'internal/engine/streamtype/shell_platform_other.go'
  'internal/engine/streamtype/shell_platform_unix.go'
  'internal/engine/streamtype/shell_platform_windows.go'
  'internal/engine/streamtype/shell_pty_drain_unix_test.go'
  'internal/engine/streamtype/shell_restricted_test.go'
  'internal/engine/streamtype/shell_windows_test.go'
  'internal/engine/streamtype/streamtype.go'
)
declare -A IMPORTED=()
load_imported() {
  local path
  for path in "${BITBANG_DERIVED[@]}"; do IMPORTED["$path"]=1; done
}

# --- Exemption: vendored third-party files ---------------------------------
# Files copied verbatim from a third-party package (xterm.js, say) keep their
# own licence (THIRD_PARTY_NOTICES.md section 3) and must NOT gain an AGPL
# header. The list is third_party/vendored.sha256, which pins each file's
# content: a listed file is exempt only while it matches its hash, and a
# mismatch fails the gate. An edited vendored file, or a new file beside
# them, therefore gets no exemption until a reviewed manifest change says so.
readonly VENDORED_MANIFEST='third_party/vendored.sha256'
# Trees holding only vendored files: every file in them must be listed.
readonly VENDORED_TREES=('internal/control/web/vendor')
declare -A VENDORED=()
vendored_drift=()
load_vendored() {
  local want path got
  [[ -f "$VENDORED_MANIFEST" ]] || return 0
  while read -r want path; do
    [[ -z "$want" || "$want" == '#'* ]] && continue
    got="$(sha256sum -- "$path" 2>/dev/null | cut -d' ' -f1)"
    if [[ "$got" == "$want" ]]; then
      VENDORED["$path"]=1
    else
      vendored_drift+=("$path")
    fi
  done <"$VENDORED_MANIFEST"
}

main() {
  load_imported
  load_vendored
  local checked=0 skipped=0 file
  local -a missing=() relicensed=()

  if [[ ${#vendored_drift[@]} -gt 0 ]]; then
    printf '\n%s\n' "Vendored file(s) missing or not matching $VENDORED_MANIFEST:"
    for file in "${vendored_drift[@]}"; do
      printf '  %s\n' "$file"
      annotate_error "$file"
    done
    printf '\n%s\n' "Re-vendor the pinned version, or record the change there and in THIRD_PARTY_NOTICES.md."
    return 1
  fi

  # Every file in a vendored tree is listed (and so pinned): nothing rides
  # along unpinned beside the vendored files (a source map, a worker).
  local -a unlisted=()
  while IFS= read -r -d '' file; do
    [[ -n "${VENDORED[$file]:-}" ]] || unlisted+=("$file")
  done < <(find "${VENDORED_TREES[@]}" -type f -print0 2>/dev/null | sort -z)
  if [[ ${#unlisted[@]} -gt 0 ]]; then
    printf '\n%s\n' "File(s) in a vendored tree not listed in $VENDORED_MANIFEST:"
    for file in "${unlisted[@]}"; do
      printf '  %s\n' "$file"
      annotate_error "$file"
    done
    return 1
  fi

  while IFS= read -r -d '' file; do
    if is_excluded_dir "$file" || is_excluded_file "$file"; then
      skipped=$((skipped + 1))
      continue
    fi

    if [[ -n "${IMPORTED[$file]:-}" || -n "${VENDORED[$file]:-}" ]]; then
      skipped=$((skipped + 1))
      # They keep their own licence: an AGPL header there is a mistake.
      has_header "$file" && relicensed+=("$file")
      continue
    fi

    if is_allowlisted "$file"; then
      skipped=$((skipped + 1))
      # Keep the allowlist from rotting: tell maintainers when an entry is no
      # longer needed. A warning, not a failure, so a fix PR is never blocked.
      if has_header "$file"; then
        printf 'notice: %s now has a license header - remove it from ALLOWLIST in %s\n' \
          "$file" "${BASH_SOURCE[0]}" >&2
      fi
      continue
    fi

    checked=$((checked + 1))
    if ! has_header "$file"; then
      missing+=("$file")
    fi
  done < <(git ls-files -z -- "${SOURCE_GLOBS[@]}")

  if [[ ${#relicensed[@]} -gt 0 ]]; then
    printf '\n%s\n' "'$SPDX_TAG' in ${#relicensed[@]} imported or vendored file(s):"
    for file in "${relicensed[@]}"; do
      printf '  %s\n' "$file"
      annotate_error "$file" 'AGPL header on a file with its own licence' "$file keeps its own licence: remove '$SPDX_TAG'"
    done
    printf '\n%s\n' "Files imported from BitBang keep their MIT licence, vendored files theirs (THIRD_PARTY_NOTICES.md): remove the AGPL header."
    return 1
  fi

  if [[ ${#missing[@]} -gt 0 ]]; then
    printf '\n%s\n' "Missing '$SPDX_TAG' in ${#missing[@]} file(s):"
    for file in "${missing[@]}"; do
      printf '  %s\n' "$file"
      annotate_error "$file"
    done
    cat <<EOF

Every source file needs the SPDX header from CLAUDE.md. Copy the block for
your language ("License Headers" section) to the top of each file above; for
scripts with a shebang, the shebang stays on line 1 and the header follows.

If a file genuinely does not need one, add it to EXCLUDE_FILE_GLOBS or
ALLOWLIST in scripts/check-license-headers.sh with a comment explaining why.
EOF
    return 1
  fi

  printf 'License headers OK: %d file(s) checked, %d skipped (config/allowlisted).\n' \
    "$checked" "$skipped"
  return 0
}

main "$@"
