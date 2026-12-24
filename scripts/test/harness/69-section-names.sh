#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Sections share one shell, and one that others need is loaded once: a name of
# its own that a section between them sets to something else is what the later
# one finds. A section that needs it may set it, knowing whose it is.
sn_clashes() { # DIR
  (cd "$1" && awk '
    FNR == 1 {f = FILENAME; sub(/\.sh$/, "", f); file[++n] = f}
    /^# needs: / {need[f] = need[f] " " $3}
    {
      s = $0; sub(/^export /, "", s)
      while (match(s, /^[A-Z][A-Z0-9_]*=/)) {
        k = substr(s, 1, RLENGTH - 1); v = substr(s, RLENGTH + 1)
        if (v ~ /^"/) {rest = ""} else {rest = v; sub(/^[^ ]*/, "", rest); v = substr(v, 1, length(v) - length(rest))}
        sub(/^ +/, "", rest)
        # Before a command, it is set for that command alone.
        if (rest != "" && rest !~ /^([A-Z][A-Z0-9_]*=|#)/) break
        if (!((k, f) in val)) {val[k, f] = v; names[k] = names[k] " " f}
        s = rest
      }
    }
    function full(p, i) {for (i = 1; i <= n; i++) if (index(file[i], p) == 1) return file[i]}
    function needs(a, b, l, c, i, x) { # whether section a comes to b by its needs
      c = split(need[a], l, " ")
      for (i = 1; i <= c; i++) {x = full(l[i]); if (x == b || needs(x, b)) return 1}
      return 0
    }
    END {
      for (i = 1; i <= n; i++) {c = split(need[file[i]], l, " "); for (j = 1; j <= c; j++) needed[full(l[j])] = 1}
      for (k in names) {
        c = split(names[k], l, " ")
        for (i = 1; i <= c; i++) for (j = 1; j <= c; j++)
          if (i != j && (l[i] in needed) && val[k, l[i]] != val[k, l[j]] && !needs(l[j], l[i]) && !needs(l[i], l[j]))
            print l[j] " sets " k ", which is " l[i] "\047s, and what needs " l[i] " would find it changed: give it a name of its own"
      }
    }' [0-9][0-9]-*.sh)
}
sn_none() { local o; o="$(sn_clashes "$1")"; [ -z "$o" ] || { echo "$o" >&2; return 1; }; }
check "section names: no section changes a name of one that others need" sn_none scripts/test/harness
SN_DIR="$(mktemp -d)"
cp scripts/test/harness/*.sh "$SN_DIR"
sed -i 's/^CP_GIT=/G=/' "$SN_DIR/13-ci-paths.sh"
check "section names guard: 13-ci-paths setting 02-stale-evidence's G is found, and told what to do" \
  eval 'sn_clashes "$SN_DIR" | grep -x "13-ci-paths sets G, which is 02-stale-evidence.s, .*: give it a name of its own" >/dev/null'
rm -rf "${SN_DIR:?}"
