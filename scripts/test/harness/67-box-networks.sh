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

# check-networks.sh, over a repository of its own for each case.
BN_BASE="$BN/base"
bn_put() { mkdir -p "$(dirname "$1")"; cat >"$1"; }
bn_put "$BN_BASE/scripts/lib/build.sh" <scripts/lib/build.sh
for f in web/tests-runtime/compose.yaml e2e/compose.yaml deploy/test/world.yaml deploy/test/peers.yaml; do bn_put "$BN_BASE/$f" <"/work/carriers/$f"; done
printf '# docker network create x\ndocker network rm x\n' | bn_put "$BN_BASE/scripts/a.sh"
printf 'services:\n  a: {}\nnetworks:\n  edge: {}\n' | bn_put "$BN_BASE/deploy/turn/compose.yaml"
printf 'services:\n  a: {}\nnetworks:\n  public: !override { external: true, name: "${N:?}" }\n' | bn_put "$BN_BASE/deploy/test/over.yaml"
printf 'services:\n  a:\n    network_mode: bridge\n' | bn_put "$BN_BASE/new/bridge.yaml"
bn_check() { # [FILE], which is then what stdin has
  local d
  d="$(mktemp -d "$BN/repo.XXXXXX")"
  cp -r "$BN_BASE/." "$d"
  [ $# = 0 ] || bn_put "$d/$1"
  (cd "$d" && export PATH=/usr/bin:/bin && git init -q && git add -A && bash /work/repo/scripts/check-networks.sh) >"$BN/said" 2>&1
}
bn_refused() { # FILE SAYING: with stdin as FILE, that alone is said
  ! bn_check "$1" && [ "$(grep -c '^check-networks: ' "$BN/said")" = 1 ] && grep -qF "$2" "$BN/said"
}
check "check-networks passes: lem_make_network's, the harnesses' compose files, production's and another's network" bn_check
while IFS='|' read -r f text; do
  check "check-networks refuses, saying what to do: $f" bn_refused "$f" "$f makes a network itself: call lem_make_network" < <(printf '%b' "$text")
done <<'EOF'
scripts/b.sh|docker network create --internal x\n
scripts/c.sh|docker network create --internal --subnet 172.30.9.0/24 x\n
e2e/d.sh|docker network \\\n  create --internal x\n
web/e.mjs|execFileSync('docker', ['network', 'create', 'x']);\n
deploy/bin/lem-f|true && docker network create "$n"\n
EOF
check "check-networks refuses: a second one in lib/build.sh" bn_refused scripts/lib/build.sh "scripts/lib/build.sh makes a network itself" \
  < <(cat scripts/lib/build.sh; echo 'docker network create y')
while IFS='|' read -r n text; do
  check "check-networks refuses, saying what to do: a compose file's network $n" bn_refused new/compose.yml "places the network $n: give it" \
    < <(printf '%b' "services:\n  a: {}\n$text")
done <<'EOF'
default|
default|  b:\n    network_mode: bridge\n
bare|networks:\n  bare:\n    internal: true\n
fixed|networks:\n  ok:\n    ipam:\n      config:\n        - subnet: ${N:?}.0/24\n  fixed:\n    ipam:\n      config:\n        - subnet: 172.30.9.0/24\n
EOF
while IFS='|' read -r what text; do
  check "check-networks refuses: a compose file $what, with no network named" bn_refused new/compose.yml "places the network default: give it" \
    < <(printf '%b' "$text")
done <<'EOF'
indented by four|services:\n    a:\n        network_mode: bridge\n    b:\n        image: x\n
in flow style|services: {a: {image: x}}\n
whose one service has an empty network_mode|services:\n  a:\n    network_mode: ""\n
EOF
bn_wired() {
  grep -qF '  scripts/check-networks.sh >>"$LOGS/always.log" 2>&1 &&' scripts/gate.sh &&
    sed -n '/^  static:$/,/^  [a-z]/p' .github/workflows/gate.yml | grep -xF '        run: ./scripts/check-networks.sh' >/dev/null
}
check "check-networks: run by the gate, here and in CI" bn_wired
rm -rf "$BN" web/tests-runtime
