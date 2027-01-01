#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# Which planted faults a run of scripts/faults.sh puts in: its jobs' parts hold
# each one once, and a change gets those it reaches. In a repository of its own,
# the script cut where it starts to build.
FP=/tmp/fault-parts
rm -rf "$FP" && mkdir -p "$FP/web/dashboard/src/lock"
cp -r scripts "$FP/" && cp -r web/dashboard/faults "$FP/web/dashboard/"
sed -i '/^image="/,$d' "$FP/scripts/faults.sh" && echo 'printf "%s\n" "${@:-all}"' >>"$FP/scripts/faults.sh"
fp_git() { /usr/bin/git -C "$FP" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@"; }
fp_git init -q && fp_git add -A && fp_git commit -qm base
fp() { (cd "$FP" && PATH="/usr/bin:/bin" bash scripts/faults.sh "$@") 2>&1 | grep -v '^==> '; } # its ids, one a line
fp_ids() { jq -r '.faults[].id' "$FP"/web/dashboard/faults/*.json "$FP"/web/dashboard/faults/browser/*.json | sort; }
fp_since() { [ "$(LEM_FAULTS_SINCE=HEAD fp | sort)" = "$(sort <<<"$1")" ]; }
fp_undo() { fp_git reset -q --hard && fp_git clean -qfd; }

check "faults: three parts hold every fault, each once" \
  eval '[ "$(fp_ids | wc -l)" -gt 600 ] && [ "$(for k in 1 2 3; do LEM_FAULTS_PART=$k/3 fp; done | sort)" = "$(fp_ids)" ]'
check "faults: ... in parts of a size" eval '[ "$(LEM_FAULTS_PART=1/3 fp | wc -l)" -le $(($(fp_ids | wc -l) / 3 + 1)) ]'
check "faults: no part asked for: all, as before" test "$(fp)" = all
for p in 0/3 4/3 3 x/3 1/0; do check "faults: part $p is refused" eval '! (cd "$FP" && LEM_FAULTS_PART='"$p"' PATH=/usr/bin:/bin bash scripts/faults.sh >/dev/null 2>&1)'; done
check "faults: ids beside a part are refused" eval '! (cd "$FP" && LEM_FAULTS_PART=1/3 PATH=/usr/bin:/bin bash scripts/faults.sh x >/dev/null 2>&1)'

check "faults since: nothing changed: none" fp_since ""
FP_FILE="$(jq -r '.faults[0].file' web/dashboard/faults/lock.json)" FP_TEST="$(jq -r '.faults[0].test.file' web/dashboard/faults/lock.json)"
for f in "$FP_FILE" "$FP_TEST"; do
  mkdir -p "$FP/web/dashboard/src/$(dirname "$f")" && echo x >"$FP/web/dashboard/src/$f" && fp_git add -A
  check "faults since: src/$f changed: those that name it, and no other" fp_since \
    "$(jq -r --arg f "$f" '.faults[] | select(.file == $f or (.test | objects | .file) == $f) | .id' web/dashboard/faults/*.json web/dashboard/faults/browser/*.json)"
  fp_undo
done
mkdir -p "$FP/web/tests-runtime/tests/specs" && echo x >"$FP/web/tests-runtime/tests/specs/lock-store.spec.ts" && fp_git add -A
check "faults since: the browser's spec changed: its faults" fp_since "$(jq -r '.faults[].id' web/dashboard/faults/browser/lock-store.json)"
fp_undo
jq '.faults[3].put = "x"' web/dashboard/faults/lock.json >"$FP/web/dashboard/faults/lock.json"
check "faults since: a fault written anew: that one" fp_since "$(jq -r '.faults[3].id' web/dashboard/faults/lock.json)"
fp_undo
for f in scripts/faults.sh scripts/lib/build.sh web/dashboard/scripts/faults.mjs web/dashboard/package.json web/pnpm-lock.yaml .github/workflows/lock-net.yml; do
  mkdir -p "$FP/$(dirname "$f")" && echo '# x' >>"$FP/$f" && fp_git add -A
  check "faults since: $f changed: all" fp_since "$(fp_ids)"
  fp_undo
done
check "faults since: a commit that is not there fails" eval '! (cd "$FP" && LEM_FAULTS_SINCE=none PATH=/usr/bin:/bin bash scripts/faults.sh >/dev/null 2>&1)'
rm -rf "$FP"
