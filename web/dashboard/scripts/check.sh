#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The dashboard and design system check, run in the dashboard image
# (web/dashboard/Dockerfile's CMD) from web/dashboard, with no network:
#
#   sh scripts/check.sh                 # every check: tsc -b, eslint,
#                                       # prettier, vitest, both builds, the
#                                       # design system's own with its
#                                       # catalog; then
#                                       # the admin-bundle check and
#                                       # check-rules (its self-test first),
#                                       # which read dist
#   sh scripts/check.sh --quick FILE... # tsc -b, eslint and prettier on the
#                                       # files, the vitest files that import
#                                       # them (vitest related), check-rules
#                                       # on the tree (no dist); a file of the
#                                       # design system: ../design-system/...
#
# The checks run at once, each into its own log; the logs are printed in a
# fixed order once all have ended, and the check fails if any did. Every
# check reads the sources only: the two builds write dist and dist-admin,
# which eslint and prettier ignore. --quick is for the inner loop
# (scripts/dev.sh); it never stands for the whole check.
set -u
LOGS="$(mktemp -d)"
names=""
pids=""

run() {
  name="$1"
  shift
  names="$names $name"
  ("$@" >"$LOGS/$name.log" 2>&1; echo $? >"$LOGS/$name.rc") &
  pids="$pids $!"
}

mode=full
if [ "${1:-}" = --quick ]; then
  mode=quick
  shift
  [ "$#" -gt 0 ] || { echo "check: --quick needs files (paths from web/dashboard)" >&2; exit 2; }
  run tsc pnpm exec tsc -b --noEmit
  lint=""
  for f in "$@"; do
    case "$f" in *.ts | *.tsx | *.js | *.jsx | *.mjs) lint="$lint $f" ;; esac
  done
  # shellcheck disable=SC2086 # the file list, split on purpose
  [ -z "$lint" ] || run eslint pnpm exec eslint $lint
  run prettier pnpm exec prettier --check --ignore-unknown "$@"
  run vitest pnpm exec vitest related --run --passWithNoTests "$@"
  case " $*" in
    *" ../design-system/"*)
      run ds-tsc pnpm --dir ../design-system exec tsc -b --noEmit
      run ds-vitest pnpm --dir ../design-system exec vitest run
      ;;
  esac
  run rules node scripts/check-rules.mjs
else
  run tsc pnpm exec tsc -b --noEmit
  run eslint pnpm exec eslint .
  run prettier pnpm exec prettier --check .
  run vitest pnpm exec vitest run
  run build pnpm exec vite build
  run build-admin pnpm exec vite build --config vite.admin.config.ts
  run ds-tsc pnpm --dir ../design-system exec tsc -b --noEmit
  run ds-eslint pnpm --dir ../design-system exec eslint .
  run ds-prettier pnpm --dir ../design-system exec prettier --check .
  run ds-vitest pnpm --dir ../design-system exec vitest run
  run ds-catalog pnpm --dir ../design-system/catalog build
fi

# shellcheck disable=SC2086
wait $pids
bad=0
for name in $names; do
  rc="$(cat "$LOGS/$name.rc" 2>/dev/null || echo 1)"
  echo "==> $name (exit $rc)"
  cat "$LOGS/$name.log"
  [ "$rc" = 0 ] || bad=1
done
# After both builds, on dist: the user dashboard's dist carries none of the
# admin bundle; the dashboard rules (scripts/check-rules.mjs) hold (each check first shown to
# fail on a planted tree), no external origin in dist included.
if [ "$bad" = 0 ] && [ "$mode" = full ]; then
  echo "==> check-admin-bundle"
  node scripts/check-admin-bundle.mjs || bad=1
  echo "==> check-rules"
  { node scripts/check-rules.mjs --self-test && node scripts/check-rules.mjs; } || bad=1
fi
rm -rf "$LOGS"
if [ "$bad" = 0 ]; then echo "==> dashboard check ($mode): ok"; else echo "==> dashboard check ($mode): FAILED (see the logs above)"; fi
exit "$bad"
