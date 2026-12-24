#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# lock-same.sh: a line in a commit excuses the difference its digest is of, and no other.
LS=/tmp/lock-same
ls_git() { PATH=/usr/bin:/bin git -C "$LS/repo" -c user.name=t -c user.email=t@t "$@" >/dev/null 2>&1; }
ls_run() { (cd "$LS/repo" && PATH="$LS/bin:/usr/bin:/bin" bash scripts/lock-same.sh main) >"$LS/out" 2>&1; }
ls_said() { ls_git commit -q --allow-empty -m "$(printf 'lock: x\n\n%s' "$1")"; }
rm -rf "$LS" && mkdir -p "$LS/bin" "$LS/repo"
PATH=/usr/bin:/bin git init -q -b main "$LS/repo"
cp -r "$REPO/scripts" "$LS/repo/"
for f in web/dashboard/src/lock/same.test.ts web/dashboard/src/test-{lock,lock-table,lock-journeys,still}.ts \
  internal/control/web/a internal/protocol/wire/schema.json protocol/a; do
  mkdir -p "$LS/repo/$(dirname "$f")" && echo x >"$LS/repo/$f"
done
ls_git add -A && ls_git commit -qm base && ls_git switch -q -c feat
# It answers a run with the records of the image it is of.
cat >"$LS/bin/docker" <<'EOF2'
#!/usr/bin/env bash
case "$*" in
  buildx*) case "$*" in *lem-dashboard-base:*) echo was ;; *) echo is ;; esac ;;
  run*LOCK_SAME_ONLY*) echo "one record" ;;
  run*" was "*) cat /tmp/lock-same/was ;;
  run*" is "*) cat /tmp/lock-same/is ;;
esac
EOF2
chmod +x "$LS/bin/docker"
printf '%s\n' "aa one" "bb two" "cc three" >"$LS/was"
cp "$LS/was" "$LS/is"
check "lock-same: the same records pass" ls_run
printf '%s\n' "aa one" "dd two" "cc three" >"$LS/is"
ls_digest="$(printf 'dd two\n' | sha256sum | cut -c1-16)"
check "lock-same: a difference is refused, with the digest to answer for it" eval '! ls_run && grep -qF "Lock-Answers: $ls_digest <" "$LS/out"'
ls_said "Lock-Answers: a machine that is off says so"
check "lock-same: a line with no digest excuses nothing" eval '! ls_run'
ls_said "Lock-Answers: 0123456789abcdef a machine that is off says so"
check "lock-same: a line of another difference excuses nothing" eval '! ls_run'
ls_said "Lock-Answers: $ls_digest"
check "lock-same: a digest with no words excuses nothing" eval '! ls_run'
ls_said "Lock-Answers: $ls_digest a machine that is off says so"
check "lock-same: the line of this very difference passes, and is shown" eval 'ls_run && grep -qF "    a machine that is off says so" "$LS/out"'
printf '%s\n' "aa one" "ee two" "cc three" >"$LS/is"
check "lock-same: ... and not once the same record is another" eval '! ls_run'
printf '%s\n' "aa one" "dd two" "ff three" >"$LS/is"
check "lock-same: ... nor with one more record that differs" eval '! ls_run'
