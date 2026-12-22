#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# The networks of the runs in boxes (rt-box.sh, preview.sh and the two
# measurements): each a /24 of lem_pick_subnet's, run against a docker that
# keeps the networks it made in $FAKE/nets and $FAKE/net_subnets.
BN=/tmp/ht/bn
rm -rf "$BN" && mkdir -p "$BN/bin" "$BN/subnets" web/tests-runtime/tests/specs
chmod 700 "$BN/subnets"
touch web/tests-runtime/tests/specs/one.spec.ts
# A create waits while $BN/slow is there, a box while $BN/hold is.
cat >"$BN/bin/docker" <<'EOF'
#!/usr/bin/env bash
B=/tmp/ht/bn F=/work/fake
while_there() { while [ -e "$1" ]; do sleep 0.05; done; }
case "$1 ${2:-}" in
  "network create")
    n="${!#}" s="$*"
    case "$s" in *" --subnet "*) s="${s#* --subnet }"; s="${s%% *}" ;; *) s=172.22.0.0/16 ;; esac
    echo "$n $s" >>"$B/made"
    while_there "$B/slow"
    echo "$n" >>"$F/nets"; echo "$n $s" >>"$F/net_subnets" ;;
  "network inspect") case "$*" in *.Internal*) echo true ;; *) exec /work/bin/docker "$@" ;; esac ;;
  "network rm") for n in "${@:3}"; do sed -i "/^$n\( \|\$\)/d" "$F/nets" "$F/net_subnets"; done ;;
  "run "*)
    case "$*" in
      *--list*) echo "Total: 1 test in 1 file" ;;
      *) case "$*" in *--detach*) ;; *) while_there "$B/hold" ;; esac ;;
    esac ;;
  "logs "*) echo "Running 1 test using 1 worker" ;;
  "wait "*) while_there "$B/hold"; echo 0 ;;
  *) exec /work/bin/docker "$@" ;;
esac
EOF
chmod +x "$BN/bin/docker"
bn_reset() { fake_reset; echo 'Driver: docker' >"$FAKE/driver"; touch "$FAKE/nets" "$FAKE/net_subnets"; rm -f "$BN/made" "$BN/slow" "$BN/hold" "${BN:?}/subnets"/10.*; }
bn_env=(env -u LEM_BUILDER GITHUB_ACTIONS=true LEM_SUBNET_DIR="$BN/subnets" PATH="$BN/bin:$PATH" RT_BOX_SHARDS=1)
bn_run() { "${bn_env[@]}" RT_BOX_OUT="$BN/out" RT_PREVIEW_OUT="$BN/out" RT_PANES_OUT="$BN/out" RT_MEASURE_OUT="$BN/out" timeout -k 5 30 bash "scripts/$1.sh" >"$BN/said" 2>&1; }
bn_ours() { [[ "$1" =~ ^10\.(4[89]|5[0-9]|6[0-3])\.[0-9]+\.0/24$ ]]; }
bn_named() { # SCRIPT: its one network is a /24 of the picker's, and gone at its end
  bn_reset
  bn_run "$1" || { cat "$BN/said" >&2; return 1; }
  [ "$(wc -l <"$BN/made")" = 1 ] && bn_ours "$(cut -d' ' -f2 "$BN/made")" && [ ! -s "$FAKE/nets" ]
}
for s in rt-box preview panes-measure own-tab-measure; do
  check "box networks: $s.sh's network is a /24 of 10.48.0.0/12" bn_named "$s"
done

# With two /24s left, a run that overlooked the other's would often take it.
bn_until() { local i; for ((i = 0; i < 400; i++)); do "$@" && return; sleep 0.05; done; return 1; }
bn_made() { [ "$(wc -l 2>/dev/null <"$BN/made" || echo 0)" = "$1" ]; }
bn_leave() { # N...: all but these /24s of 10.50 are held by this test
  local n
  for ((n = 0; n < 4096; n++)); do echo "$$" >"$BN/subnets/10.$((48 + n / 256)).$((n % 256))"; done
  for n in "$@"; do : >"$BN/subnets/10.50.$n"; done
}
bn_start() { "${bn_env[@]}" RT_BOX_OUT="$BN/out-$1" bash scripts/rt-box.sh >"$BN/said-$1" 2>&1 & }
bn_apart() { # WHERE: both runs are held there, before the network is made or with it up
  local p q rc=0
  bn_reset; : >"$BN/$1"
  bn_leave 50 60
  bn_start 1; p=$!
  [ "$1" = slow ] || bn_until bn_made 1
  bn_start 2; q=$!
  bn_until bn_made 2 || rc=1
  [ "$(cut -d' ' -f2 "$BN/made" | sort | paste -sd' ')" = "10.50.50.0/24 10.50.60.0/24" ] || rc=1
  rm -f "$BN/$1"
  wait "$p" && wait "$q" && return "$rc"
}
check "box networks: two runs at once never overlap, neither network made yet" bn_apart slow
check "box networks: ... nor with the first one's up" bn_apart hold

bn_again() { # SIGNAL: the one /24 left is held while the run is up, and free once it has gone
  local p rc=0
  bn_reset; : >"$BN/hold"
  bn_leave 70
  bn_start 1; p=$!
  bn_until test -s "$FAKE/nets" || rc=1
  ! bn_run rt-box && grep -q '^rt-box: no free /24 in .*Wait for a run to end' "$BN/said" || rc=1
  { kill "-$1" "$p"; rm -f "$BN/hold"; wait "$p"; } 2>/dev/null
  # What lem_sweep does for a run that could not.
  [ "$1" != KILL ] || { : >"$FAKE/nets"; : >"$FAKE/net_subnets"; }
  bn_run rt-box && [ "$(tail -1 "$BN/made" | cut -d' ' -f2)" = 10.50.70.0/24 ] && return "$rc"
}
for s in TERM KILL; do check "box networks: a run ended by $s leaves its /24 to the next" bn_again "$s"; done
bn_reset
echo other >"$FAKE/nets"; echo "other 10.0.0.0/8" >"$FAKE/net_subnets"
check "box networks: with another project over the whole range it fails, saying whose it is and what to do" \
  eval '! bn_run rt-box && [ ! -e "$BN/made" ] && grep -q "another project.*take it down .*or name other addresses" "$BN/said"'

# Any network Docker is left to place.
bn_unnamed() { # DIR: the scripts that make one
  local f
  for f in $(find "$1" -name '*.sh' -not -path '*/test/*'); do
    sed -e ':a' -e '/\\$/{N;s/\\\n//;ba' -e '}' "$f" | grep -vE '^ *#' | sed 's/ *[;|]/\n/g; s/&&/\n/g' |
      grep -E 'docker +network +create( |$)' | grep -qvE -- '--subnet[ =]' || continue
    echo "$f makes a network without --subnet: Docker then gives it a whole /16 of the about 30 it has for every project on the machine. Use lem_make_network (scripts/lib/build.sh), or name a /24 from lem_pick_subnet" >&2
    echo "$f"
  done
}
check "networks: every one a script makes names its subnet" test -z "$(bn_unnamed scripts)"
mkdir -p "$BN/by"
printf 'docker network create --internal x\n' >"$BN/by/a.sh"
printf 'docker network create --internal \\\n  --label a=b x >/dev/null\n' >"$BN/by/b.sh"
printf 'docker network create --internal \\\n  --subnet 10.48.30.0/24 x\n# docker network create x\n' >"$BN/by/c.sh"
printf 'docker network create --subnet "$n" x && docker network create y\n' >"$BN/by/d.sh"
check "networks guard: one that does not is found" \
  test "$(bn_unnamed "$BN/by" 2>"$BN/said" | sed 's#.*/##' | sort | paste -sd' ')" = "a.sh b.sh d.sh"
check "networks guard: ... and told what to do instead" test "$(grep -c 'Use lem_make_network' "$BN/said")" = 3

bn_compose() { # COMPOSE-FILE: its networks that name no subnet
  awk '
    function end() { if (n != "" && !s) print n; n = "" }
    /^[a-z]/ {end(); on = ($0 == "networks:"); next}
    !on {next}
    /^  [a-z]/ {end(); n = $1; s = 0}
    /^ +- subnet: ./ {s = 1}
    END {end()}' "$1"
}
for f in web/tests-runtime/compose.yaml e2e/compose.yaml deploy/test/world.yaml deploy/test/peers.yaml; do
  check "networks: every one of $f names its subnet" test -z "$(bn_compose "/work/carriers/$f")"
  sed '/^ *- subnet: /d' "/work/carriers/$f" >"$BN/c.yaml"
  check "networks guard: ... and without that it is found" test -n "$(bn_compose "$BN/c.yaml")"
done
rm -rf "$BN" web/tests-runtime
