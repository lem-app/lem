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
# Planted-defect runs for the installer's lifecycle phase (ADR-0005 §11.3;
# CLAUDE.md: every control has a test that fails without it). The lifecycle
# phase boots only where systemd can run as PID 1 in a container (GitHub's
# runners), so this is a manual tool: it plants ONE defect in this
# checkout's source, runs scripts/installer-test.sh on one distribution
# (the test releases are rebuilt from the planted source, so the defect is
# inside the lifecycle container), restores the file, and succeeds only if
# the plant's named case FAILED. Other cases that fail because of the plant
# (a broken install fails everything after it) are listed, not judged.
#
#   scripts/installer-plant.sh --list
#   scripts/installer-plant.sh --check            # every plant applies; nothing is run
#   scripts/installer-plant.sh PLANT DISTRO       # one run
#
# It refuses a checkout with local changes, and puts every planted file
# back (git checkout) on exit, whatever happens.
# ---------------------------------------------------------------------------

set -euo pipefail
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# id|file|perl -0 expression|the case that must FAIL|distributions (all if empty)|also required in the log
PLANTS=$(
  cat <<'EOF'
reset-failed|internal/install/update.go|s/\t_ = in\.Systemd\.ResetFailed\(s\.ctx, unitAgent\)\n(\tif err := in\.Systemd\.Start\(s\.ctx, unitAgent\); err != nil \{\n\t\treturn err\n\t\}\n\tif err := in\.step\("rollback started"\))/$1/|chain: a crash-looping 0.4.0 is rolled back (I-11)||
health-always|internal/install/health.go|s/(func \(s \*session\) health\(v string, needConnected bool\) error \{\n)/$1\treturn nil\n/|chain: a crash-looping 0.4.0 is rolled back (I-11)||
staging-tmp|install.sh|s/\tstage="\$lib\/\.staging-\$rnd"/\tstage="\/tmp\/.lem-staging-\$rnd"/|install.sh installed 0.1.0||
g1-marker|e2e/installer/entry.sh|s/\n  refuse "no root-owned marker \/etc\/lem-installer-test: this is not the purpose-built image"\n/\n  :\n/|G-1 (lifecycle): no marker||
nnp|internal/agent/resources/internal/tmux/units/lem-agent.service|s/\nNoNewPrivileges=yes\n/\n/|fresh: the agent runs with NoNewPrivs (S-04)||
linger|internal/install/install.go|s/\tyes := flag\n/\tyes := false \&\& flag\n/|linger: enabled with consent, by logind, as the user (I-05)||
uninstall-stop|internal/install/uninstall.go|s/\t\tif err := in\.Systemd\.DisableNow\(ctx, u\); err != nil \{/\t\tif err := error(nil); err != nil \&\& u != "" {/|uninstall: no lem or Lem tmux process is left||
verify-runtime|internal/install/units.go|s/verr := s\.in\.Systemd\.Verify\(s\.ctx, rd\.join\(verifyRuntime\), paths\)/verr := s.in.Systemd.Verify(s.ctx, s.in.Layout.RuntimeDir, paths)/|install.sh installed 0.1.0|ubuntu2204|Failed to connect to bus
EOF
)

field() { awk -F'|' -v id="$1" -v n="$2" '$1 == id {print $n}' <<<"$PLANTS"; }
ids() { cut -d'|' -f1 <<<"$PLANTS"; }

apply() { # id: plant it; fails unless the file changed
  local f expr
  f="$(field "$1" 2)"
  expr="$(field "$1" 3)"
  [ -n "$f" ] || { echo "installer-plant: no plant $1 (see --list)" >&2; return 2; }
  cp -- "$f" "$f.plant-orig"
  EXPR="$expr" perl -0pi -e 'eval $ENV{EXPR}; die $@ if $@' -- "$f"
  if cmp -s -- "$f" "$f.plant-orig"; then
    rm -f -- "$f.plant-orig"
    echo "installer-plant: $1 did not apply to $f (the source moved?)" >&2
    return 1
  fi
  rm -f -- "$f.plant-orig"
  git --no-pager diff --stat -- "$f"
}
restore() { git checkout -q -- "$@" 2>/dev/null || true; }

case "${1:-}" in
  --list)
    awk -F'|' '{printf "%-16s %-14s must fail: %s\n", $1, ($5 == "" ? "all" : $5), $4}' <<<"$PLANTS"
    exit 0
    ;;
  --check)
    [ -z "$(git status --porcelain)" ] || { echo "installer-plant: the checkout has local changes" >&2; exit 2; }
    bad=0
    for id in $(ids); do
      f="$(field "$id" 2)"
      if apply "$id" >/dev/null; then echo "ok   $id applies to $f"; else bad=1; fi
      restore "$f"
    done
    exit "$bad"
    ;;
esac
[ $# = 2 ] || { echo "usage: $0 --list | --check | PLANT DISTRO" >&2; exit 2; }
PLANT="$1"
DISTRO="$2"
[ -n "$(field "$PLANT" 2)" ] || { echo "installer-plant: no plant $PLANT (see --list)" >&2; exit 2; }
only="$(field "$PLANT" 5)"
if [ -n "$only" ] && [ "$only" != "$DISTRO" ]; then
  echo "installer-plant: $PLANT applies to $only only" >&2
  exit 2
fi
[ -z "$(git status --porcelain)" ] || { echo "installer-plant: the checkout has local changes" >&2; exit 2; }
FILE="$(field "$PLANT" 2)"
WANT="$(field "$PLANT" 4)"
ALSO="$(field "$PLANT" 6)"
trap 'restore "$FILE"' EXIT
apply "$PLANT"

OUT="${LEM_INSTALLER_OUT:-$REPO_ROOT/e2e/installer/out}"
LOG="$(mktemp)"
echo "==> $PLANT on $DISTRO: the case that must fail: $WANT"
set +e
LEM_INSTALLER_OUT="$OUT" scripts/installer-test.sh "$DISTRO" >"$LOG" 2>&1
rc=$?
set -e
restore "$FILE"
# No FAIL line at all (the plant changed nothing the suite sees) is a
# result, not an error: grep's status must not end the script.
fails="$({ grep -E '^(FAIL|  \[[a-z0-9]+\] FAIL) ' "$LOG" || true; } | sed 's/^  \[[a-z0-9]*\] //' | sort -u)"
echo "==> the run exited $rc; its FAIL lines:"
printf '%s\n' "${fails:-  (none)}"
if ! grep -qF -- "FAIL $WANT" "$LOG"; then
  echo "PLANT NOT CAUGHT: $PLANT on $DISTRO: \"$WANT\" did not fail" >&2
  tail -n 200 "$LOG" >&2
  exit 1
fi
if [ -n "$ALSO" ] && ! grep -qF -- "$ALSO" "$LOG"; then
  echo "PLANT NOT CAUGHT as described: \"$WANT\" failed, but the log never says \"$ALSO\"" >&2
  exit 1
fi
echo "PLANT CAUGHT: $PLANT on $DISTRO: \"$WANT\" failed${ALSO:+ (and the log says \"$ALSO\")}"
