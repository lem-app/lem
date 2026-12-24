# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# --- check-lost-status.sh: what it refuses, each beside its safe neighbour,
# and the step of release-verify.yml that a bare `!` let a test build through.
LS=/tmp/lost-status
rm -rf "$LS" && mkdir -p "$LS"
mkdir -p "$LS/docker"
cat >"$LS/docker/docker" <<'EOS'
#!/bin/sh
case "$1 $2" in
  "image inspect") ;;
  "run "*) exec /usr/local/bin/lost-status ;;
  *) echo "docker $*: not faked" >&2; exit 1 ;;
esac
EOS
chmod +x "$LS/docker/docker"
ls_check() { # FILE, which is what stdin has, the only one of its repository
  rm -rf "$LS/repo" && mkdir -p "$LS/repo/$(dirname "$1")" "$LS/repo/docker" "$LS/repo/scripts" && cat >"$LS/repo/$1"
  (cd "$LS/repo" && export PATH="$LS/docker:/usr/bin:/bin" && git init -q && git add -A && touch docker/harness-test.Dockerfile &&
    cp -r /work/repo/scripts/lib /work/repo/scripts/lost-status scripts/ && bash /work/repo/scripts/check-lost-status.sh) >"$LS/said" 2>&1
}
ls_refused() { # FILE LINE SAYING: that alone is said
  ! ls_check "$1" && [ "$(wc -l <"$LS/said")" = 1 ] && grep -qF "check-lost-status: $1:$2: " "$LS/said" && grep -qF -- "$3" "$LS/said"
}
LS_GREP='`grep X >/dev/null` for `grep -q X`' LS_HEAD='`sed -n 1p` for `head -1`' LS_AWK='decide in END' LS_BANG='then echo why; exit 1; fi`'
ls_pair() { # NAME FILE SAYING HEAD BAD SAFE: BAD behind HEAD is refused at its first line, SAFE is not
  local line
  line=$(($(printf '%b' "$4" | wc -l) + 1))
  check "check-lost-status refuses, saying what to write: $1" ls_refused "$2" "$line" "$3" < <(printf '%b%s\n:\n' "$4" "$5")
  check "check-lost-status: ... and lets its neighbour be: $6" ls_check "$2" < <(printf '%b%s\n:\n' "$4" "$6")
}
LS_E='#!/usr/bin/env bash\nset -euo pipefail\n' LS_U='#!/usr/bin/env bash\nset -uo pipefail\n' LS_NO='#!/usr/bin/env bash\nset -eu\n'
ls_pair "grep -q in a condition" scripts/a.sh "$LS_GREP" "$LS_U" 'if a | grep -q x; then b; fi' 'if a | grep x >/dev/null; then b; fi'
ls_pair "q in a cluster, behind &&" e2e/a.sh "$LS_GREP" "$LS_U" 'a | grep -vqxF x && b' 'grep -vqxF x <<<"$(a)" && b'
ls_pair "grep -q behind a !" deploy/a.sh "$LS_GREP" "$LS_U" '! a | grep -q x || b' '! grep -q x a || b'
ls_pair "grep -m1 in the middle" scripts/a.sh "$LS_GREP" "$LS_U" 'a | grep -m1 x | b || c' 'a | grep -e -m1 | b || c'
ls_pair "set -e reads a plain pipeline" scripts/a.sh "$LS_GREP" "$LS_E" 'a | grep -q x' 'a | grep -q x || true'
ls_pair "... where nothing else does" scripts/a.sh "$LS_HEAD" "$LS_E" 'a | head -5' '{ a || :; } | head -5'
ls_pair "a function's last command" scripts/a.sh "$LS_GREP" "$LS_U" 'f() { a | grep -q x; }' 'f() { a | head -5; b; }'
ls_pair "a status asked for by \$?" scripts/a.sh "$LS_GREP" "$LS_U" 'a | grep -q x; rc=$?' 'a | grep -q x; rc=1'
ls_pair "head, assigned under set -e" scripts/a.sh "$LS_HEAD" "$LS_E" 'x="$(a | head -1)"' 'local x="$(a | head -1)"'
ls_pair "head, assigned and asked for" scripts/a.sh "$LS_HEAD" "$LS_U" 'x="$(a | head -n 1)" || b' 'x="$(a | head -n 1)"'
ls_pair "head, its text compared" scripts/a.sh "$LS_HEAD" "$LS_E" 'x=$(a | head -c 3)' '[ "$(a | head -c 3)" = b ] || c'
ls_pair "awk that exits" scripts/a.sh "$LS_AWK" "$LS_U" "a | awk '/x/ {exit 1}' || b" "a | awk '/x/ {bad = 1} END {exit bad}' || b"
ls_pair "sed that quits" scripts/a.sh "$LS_HEAD" "$LS_U" "a | sed '/x/q' && b" "a | sed -n '/q/p' && b"
ls_pair "a string given to eval" scripts/test/harness/90-a.sh "$LS_GREP" '' "check a eval 'a | grep -q x'" "check a bash -c 'a | grep -q x'"
ls_pair "a shell given pipefail" scripts/a.sh "$LS_GREP" "$LS_NO" "bash -eo pipefail -c 'a | grep -q x'" "bash -ec 'a | grep -q x'"
ls_pair "a string that sets pipefail" scripts/a.sh "$LS_GREP" "$LS_NO" "bash -c 'set -o pipefail; a | grep -q x'" "a | grep -q x"
ls_pair "a file others source" scripts/lib/a.sh "$LS_HEAD" '' 'f() { x="$(a | head -1)"; b; }' 'f() { b <(a | head -1); }'
ls_pair "a program of deploy/bin" deploy/bin/lem-a "$LS_GREP" "$LS_E" 'a | grep -q x && b' 'grep -q x <<<"$a" && b'
for file in install.sh docker/a/install.sh web/a/entry.sh web/a/entry; do
  ls_pair "one of $file" "$file" "$LS_GREP" "$LS_E" 'a | grep -q x' 'a | grep x'
done
ls_pair "a bare ! under set -e" scripts/a.sh "$LS_BANG" "$LS_NO" '! a x' '! a x || b'
ls_pair "a bare ! behind &&" scripts/a.sh "$LS_BANG" "$LS_NO" 'a && ! b' 'a && ! b || c'
ls_pair "a bare ! amid a function" scripts/a.sh "$LS_BANG" "$LS_NO" 'f() { ! a; b; }' 'f() { b; ! a; }'
ls_pair "a bare ! amid a string" e2e/a.sh "$LS_BANG" '#!/bin/sh\n' "sh -c '! a; b'" "sh -c 'b; ! a'"
ls_pair "a bare ! before another command's return" scripts/a.sh "$LS_BANG" "$LS_NO" 'f() { ! a; return 0; }' 'f() { ! a; return; }'
LS_Y='jobs:\n  a:\n    steps:\n      - name: b\n        run: |\n'
ls_pair "a bare ! in a workflow's step" .github/workflows/a.yml "$LS_BANG" "$LS_Y" '          ! a x; b' '          ! a x || exit 1; b'
ls_pair "a step whose shell is bash, which sets pipefail" .github/workflows/a.yml "$LS_GREP" \
  "${LS_Y/        run/        shell: bash\\n        run}" '          a | grep -q x || exit 1' '          a | grep x >/dev/null || exit 1'
LS_RUN='jobs:\n  a:\n    steps:\n      - name: b\n        shell: bash\n'
ls_pair "a run: in single quotes" .github/workflows/a.yml "$LS_GREP" "$LS_RUN" "        run: 'a ''b'' | grep -q x && c' # d" "        run: 'a ''b'' | grep x >/dev/null && c' # d"
ls_pair "a run: in double quotes" .github/workflows/a.yml "$LS_GREP" "$LS_RUN" '        run: "a \"b\" | grep -q x && c"' '        run: "a \"b\" | grep x >/dev/null && c"'
check "check-lost-status refuses a quoted run: of several lines" ls_refused .github/workflows/a.yml 6 'write it as a block' < <(printf '%b        run: "a |\n          grep -q x"\n' "$LS_RUN")
check "check-lost-status: a step with no shell named has no pipefail" ls_check .github/workflows/a.yml < <(printf '%b          a | grep -q x || exit 1\n' "$LS_Y")
LS_READ='`x="$(... | sed -n 1p)"`' LS_PASS="only the loop's last pass"
ls_pair "q before an e in a cluster" scripts/a.sh "$LS_GREP" "$LS_U" 'a | grep -qFe x && b' 'a | grep -Fe -q >/dev/null && b'
ls_pair "q before an f in a cluster" scripts/a.sh "$LS_GREP" "$LS_U" 'a | grep -qf x && b' 'a | grep -fq x >/dev/null && b'
ls_pair "grep -q in a group" scripts/a.sh "$LS_GREP" "$LS_U" 'if a | { grep -q x; }; then b; fi' 'if a | { grep -q x; cat >/dev/null; }; then b; fi'
ls_pair "grep -q in a subshell, then an echo" scripts/a.sh "$LS_GREP" "$LS_U" 'a | (grep -q x && echo y) && b' 'a | (grep x >/dev/null && echo y) && b'
ls_pair "grep -q in an if that reads" scripts/a.sh "$LS_GREP" "$LS_U" 'a | if true; then grep -q x; fi && b' 'a | while read -r x; do grep -q x y; done && b'
ls_pair "grep -q under timeout" scripts/a.sh "$LS_GREP" "$LS_U" 'a | timeout -k 1 5 grep -q x && b' 'a | timeout -k 1 5 grep x >/dev/null && b'
ls_pair "grep -q under sudo" scripts/a.sh "$LS_GREP" "$LS_U" 'a | sudo -u c X=1 grep -q x && b' 'a | sudo -u c X=1 grep x >/dev/null && b'
ls_pair "a read, which takes one line" scripts/a.sh "$LS_READ" "$LS_U" 'a | read -r x && b' "a | read -rd '' x && b"
ls_pair "an eval in double quotes" scripts/a.sh "$LS_GREP" "$LS_E" 'eval "a \$x | grep -q $y"' 'eval "a \$x | grep $y >/dev/null"'
ls_pair "an eval of several words" scripts/a.sh "$LS_GREP" "$LS_E" "eval a '|' grep -q x" "eval a '|' grep x"
ls_pair "a trap" scripts/a.sh "$LS_GREP" "$LS_U" "trap 'a | grep -q x && b' EXIT" "trap 'a | grep -q x' EXIT"
ls_pair "a trap under set -e" scripts/a.sh "$LS_BANG" "$LS_NO" "trap '! a; b' EXIT" "trap '! a || b' EXIT"
ls_pair "what ssh is given" scripts/a.sh "$LS_GREP" "$LS_E" "ssh -i k h 'set -o pipefail; a | grep -q x'" "ssh -i k h 'a | grep -q x'"
ls_pair "a loop that ends a function" scripts/a.sh "$LS_PASS" "$LS_NO" 'f() { for i in 1 2; do ! a "$i"; done; }' 'f() { for i in 1 2; do ! a "$i" || return 1; done; }'
ls_pair "an if that ends such a loop" scripts/a.sh "$LS_PASS" "$LS_NO" 'f() { while c; do if d; then ! a; fi; done; }' 'f() { while ! c; do a; done; }'
ls_input() { # COMMAND, whose input is a script that sets no pipefail and loses a `!`
  printf '%b%s\na | grep -q x\n! a\nb\nE\n' "$LS_NO" "$1"
}
check "check-lost-status: a script on a shell's input" ls_refused scripts/a.sh 5 "$LS_BANG" < <(ls_input "bash <<'E'")
check "check-lost-status: ... on that of one behind ssh" ls_refused scripts/a.sh 5 "$LS_BANG" < <(ls_input 'ssh h bash -s -- "$x" <<E')
check "check-lost-status: ... and not what a script of its own reads" ls_check scripts/a.sh < <(ls_input "bash a.sh <<'E'")
ls_reads() { # TEXT: what stands behind it is read all the same
  ls_refused scripts/a.sh "$(($(printf '%s' "$1" | wc -l) + 4))" "$LS_BANG" < <(printf '%b%s\n! a\nb\n' "$LS_NO" "$1")
}
while IFS= read -r text; do
  check "check-lost-status reads on behind: $text" ls_reads "${text//@/$'\n'}"
done <<'EOS'
((x = 1 << 2))
if ((x << y)); then :; fi
for ((i = 1 << 2; i; i--)); do :; done
x=$((1 << 2)) y="$((1 << 2))"
x=$[1 << y]
x=$( ((y = 1 << 2)); a)
x=$(grep -r case b)
coproc { a; }
time -p { a; }
x[1<<2]=3
[[ -n $a ]]>x
f() [[ -n $1 ]]
c trap "it's" d
bash -c "f() $a; f"
a | { read -r x; y="$(cat)"; }
b <<'E O F'@it's@E O F
b <<"E O F"@it's@E O F
b <<E"O"F@it's@EOF
b <<\EOF@it's@EOF
b <<A <<B@it's@A@"@B
x=$(b <<EOF@it's )@EOF@)
x="$(case a in (b) c ;; esac)"
x=${a:-{}
x="${a:-{}"
x="${a#'}'}"
x=${a//[\"\']/x}
x=${a[$((1 << 2))]}
x=`echo "it's"`
x="`echo 'a"b'`"
x=$'it\'s'
[[ $a == ']]' && $b =~ [[:space:]]] ]]
for i in a; { :; }
EOS
while IFS='|' read -r text line; do
  check "check-lost-status refuses what does not parse: $text" ls_refused scripts/a.sh "$line" "cannot be read: " < <(printf '%b%s\n! a\nb\n' "$LS_NO" "$text")
done <<'EOS'
a 'b|3
a $'b|3
a "b|3
a "$(b"|3
a $(b|3
a <(b|3
a ${b|3
a $[b|4
a `b|3
[[ a|4
a <<z|3
let x=1<<y|3
if a; then b; fi c|3
for i in a; b; do c; done|3
f() a|3
{ a; }; }|3
while a; do done|3
case a in b c) d ;; esac e|3
EOS
check "check-lost-status: a script it cannot read is refused, not passed" ls_refused scripts/a.sh 3 "cannot be read: " < <(printf '%bif a; then b' "$LS_U")
ls_wired() {
  grep -qF '  scripts/check-lost-status.sh >>"$LOGS/always.log" 2>&1 &&' scripts/gate.sh &&
    sed -n '/^  license-headers:$/,/^  [a-z]/p' .github/workflows/gate.yml | grep -xF '        run: ./scripts/check-lost-status.sh' >/dev/null
}
check "check-lost-status: run by the gate, here and in CI" ls_wired

# The step as written, on a release whose binary is ours but for what it says.
ls_step() { # WORKFLOW
  awk '$0 == "      - name: The shipped binary pins exactly the production key, and is this release beside its manifest" {p = 1; next}
    p && /^        run: \|$/ {r = 1; next} r && /^          / {sub(/^          /, ""); print; next} r {p = r = 0}' "$1"
}
mkdir -p "$LS/bin" "$LS/tree" "$LS/tmp/rel"
echo 'untrusted comment: minisign public key KEY' >"$LS/tree/lem-release.pub"
touch "$LS/tmp/rel/lem-release.txt" "$LS/tmp/rel/lem-release.txt.minisig"
printf '#!/bin/sh\necho c0\n' >"$LS/bin/git"
cat >"$LS/bin/tar" <<'EOS'
#!/bin/sh
cp "$LS_LEM" "$4/lem"
EOS
cat >"$LS/lem" <<'EOS'
#!/bin/sh
[ "${2:-}" != --keys ] || { echo 0000000000000KEY; exit; }
[ -e "$(dirname "$0")/lem-release.txt" ] && v=1.2.3 || v=unknown
echo "lem $v (commit c0)"
[ -z "${LS_SAYS:-}" ] || echo "$LS_SAYS"
EOS
chmod +x "$LS/bin/git" "$LS/bin/tar" "$LS/lem"
ls_ships() { # WORKFLOW SAYS: the step passes a binary that says that too
  ls_step "$1" >"$LS/step" && [ -s "$LS/step" ] || return 2
  (cd "$LS/tree" && PATH="$LS/bin:/usr/bin:/bin" TAG=v1.2.3 RUNNER_TEMP="$LS/tmp" LS_LEM="$LS/lem" LS_SAYS="$2" bash -e "$LS/step") >"$LS/said" 2>&1
}
LS_TEST='TEST BUILD: pins test keys only; never distribute it'
ls_no_test_build() { ! ls_ships "$1" "$LS_TEST" && grep -q 'calls itself a test build' "$LS/said"; }
check "release-verify.yml: the shipped binary passes its step" ls_ships .github/workflows/release-verify.yml ''
check "release-verify.yml: ... and one that calls itself a test build does not" ls_no_test_build .github/workflows/release-verify.yml
ls_bare() { # the line as it was
  sed "s/^          if \(\"\$d\/lem\" version | grep\) 'TEST BUILD' >\/dev\/null; then\$/          ! \1 -q 'TEST BUILD'\n          if false; then/" \
    .github/workflows/release-verify.yml >"$LS/bare.yml"
  ! cmp -s .github/workflows/release-verify.yml "$LS/bare.yml" && ls_ships "$LS/bare.yml" "$LS_TEST"
}
check "release-verify.yml: ... which a bare ! let through" ls_bare
rm -rf "$LS"
