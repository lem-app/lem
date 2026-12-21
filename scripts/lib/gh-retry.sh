# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# gh_retry COMMAND...: a call to GitHub from a runner fails now and then on a
# dropped connection, and the scripts that read GitHub fail closed, so one
# such failure would refuse a sound run. Three tries, five then ten seconds
# apart; the output of the try that succeeded alone goes to stdout. Fails
# after the third.
gh_retry() {
  local i out
  for i in 1 2 3; do
    if out="$("$@")"; then
      printf '%s\n' "$out"
      return 0
    fi
    [ "$i" = 3 ] || sleep $((i * 5))
  done
  return 1
}
