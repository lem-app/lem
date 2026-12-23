# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
#
# The machine's cores, shared by the suites of every checkout. Sourced after
# build.sh.
#
#   lem_cores_take PART [WANT LEAST]  # waits its turn; LEM_CORES_GOT cores
#   lem_cores_give [SHARE]            # else they are free once the shell ends
#
# Next in line: runs that hold nothing yet, then the further parts of those
# that do; within each, who asked first. Nobody passes the one in front, or a
# large part would wait for good behind small ones.
#
# A run that waits must hold nothing another one waits for: it takes its cores
# before its place on the network, and gives them back while the network has no
# room (lem_host_enter).

# A part's container is held to what it is charged (LEM_CORES_CAP, as --cpus),
# so that none takes more. The charges are what nine of ten samples of 5 s
# stayed under, on 128 cores with several checkouts at work. WebKit's is what
# its frames need: 2.7 are in use on average, and on two it draws half as fast.
lem_cores_cost() { # PART: the cost, and the least it can do with, in REPLY
  case "$1" in
    go-test) REPLY="16 4" ;;     # a selection asks for 4: 3.4
    dashboard) REPLY="16 8" ;;   # no faster past 16
    box | topology | lane) REPLY="2 2" ;; # Chromium 2.1, Firefox 2.0
    box-webkit | topology-webkit | lane-webkit) REPLY="4 4" ;;
    harness-test) REPLY="2 2" ;; # 1.3
    preview) REPLY="2 2" ;;      # 2.0
    bundle) REPLY="1 1" ;;       # 0.4, of many containers: held to nothing
    *) echo "lem: no cost for a part called $1" >&2; return 1 ;;
  esac
}

# lem_cores_browser PART ARG...: in REPLY the part whose cost a run of
# Playwright with these arguments has. With no project named WebKit is in it.
lem_cores_browser() {
  REPLY="$1-webkit"
  shift
  case " $* " in
    *webkit*) ;;
    *" --project"[=\ ]*) REPLY="${REPLY%-webkit}" ;;
  esac
}

# lem_all_engines_ok WHAT ARG...: not every spec on every engine where other
# suites share the machine: on 2026-12-23 such runs used 57 of its 128 cores.
# A spec is named by how its file's name starts, or by a grep.
lem_all_engines_ok() {
  local what="$1" a value=""
  shift
  [ "${RT_ALL_ENGINES:-}" = 1 ] && [ "${RT_ALL_HERE:-}" != 1 ] && lem_machine_dir >/dev/null 2>&1 || return 0
  for a in "$@"; do
    [ -z "$value" ] || { value=""; continue; }
    case "$a" in
      # Those of Playwright's options that take a value.
      -gv | -G | --grep-invert | -c | --config | -j | --workers | -u | --update-snapshots | --add-reporter | --browser | --debug | \
        --global-timeout | --last-failed-file | --max-failures | --only-changed | --output | --project | --repeat-each | --reporter | \
        --retries | --run-agents | --shard | --shuffle | --test-list | --test-list-invert | --timeout | --trace | --tsconfig | \
        --ui-host | --ui-port | --update-source-method) value=1 ;;
      -g* | --grep | --grep=*) return 0 ;;
      -* | */ | "") ;;
      *) a="${a##*/}"; ! compgen -G "web/tests-runtime/tests/specs/${a%%:[0-9]*}*" >/dev/null || return 0 ;;
    esac
  done
  echo "$what: every spec on every engine takes this machine from the other suites on it. The merge queue's run does it, on the merged result, and needs no label. Name a spec or a --grep to run that here, or set RT_ALL_HERE=1 to run them all here" >&2
  return 1
}

# How much is handed out. Parts seldom use their charge at the same moment, so
# it is more than there are.
LEM_CORES="$(nproc 2>/dev/null || echo 4)"
LEM_CORES_ALL=$((LEM_CORES * 5 / 4))
LEM_CORES_KEPT=$((LEM_CORES / 8))
# Seconds between the counts of a run that waits alone, for those that end
# without a word.
LEM_CORES_LOOK=2
LEM_CORES_SHARE=
LEM_CORES_GOT=
LEM_CORES_CAP=0
LEM_CORES_N=0
LEM_CORES_ASKED=()
LEM_CORES_ASKED_AT=

# lem_cores_on: the cores are counted here. Exit 1: not on this machine. Exit
# 2: they should be, and cannot; said once.
lem_cores_on() {
  local d rc=0
  [ "${LEM_CORES_OFF:-}" != 1 ] || return 2
  d="$(lem_machine_dir)" || rc=$?
  if [ "$rc" = 0 ] && ! lem_cores_deal "$d"; then
    echo "lem: $d/cores.lock cannot be taken, and the cores of this machine are counted under it" >&2
    rc=2
  fi
  [ "$rc" != 2 ] || { echo "lem: going on uncounted, with as few cores as it can" >&2; export LEM_CORES_OFF=1; }
  return "$rc"
}

# lem_cores_cap: what --cpus is to be, in LEM_CORES_CAP: 0, which is no limit,
# where nothing is counted or the daemon refuses one.
lem_cores_cap() {
  export LEM_CORES_CAP=0
  [ "$(docker info --format '{{.CPUCfsQuota}}' 2>/dev/null)" = false ] || LEM_CORES_CAP="$LEM_CORES_GOT"
}

lem_cores_take() {
  local what="$1" want least d f state n rc=0 asked=$SECONDS say=5 look waited why=""
  local ticket="${LEM_CORES_TICKET:-${EPOCHREALTIME//[!0-9]/}}"
  lem_cores_cost "$what" || return 1
  read -r want least <<<"$REPLY"
  want="${2:-$want}" least="${3:-$least}"
  [ "$least" -le "$want" ] || least="$want"
  LEM_CORES_ASKED=("$what" "$want" "$least") LEM_CORES_ASKED_AT="$ticket" LEM_CORES_SHARE="" LEM_CORES_GOT="$want" LEM_CORES_CAP=0
  lem_cores_on || rc=$?
  case "$rc" in
    1) return 0 ;;
    2) LEM_CORES_GOT="$least"; lem_cores_cap; return 0 ;;
  esac
  d="$(lem_machine_dir)" && lem_proc_start "$BASHPID" || return 1
  LEM_CORES_N=$((LEM_CORES_N + 1))
  f="$d/part.$(tr / . <<<"${LEM_RUN%/*/*}").$BASHPID.$REPLY.$LEM_CORES_N"
  # From here on, so that a run stopped while it waits gives its place back.
  LEM_CORES_SHARE="$f"
  lem_cores_deal "$d" "$f" "waiting|$ticket|$want|$least|${LEM_CORES_RUN:-$LEM_RUN}|$what|$LEM_CHECKOUT" ||
    why="its place in line cannot be written in $d"
  lem_cores_next_look "$d"
  look=$REPLY
  while [ -z "$why" ]; do
    state=""
    # Empty for a moment while it is written.
    { IFS='|' read -r state _ n _ <"$f"; } 2>/dev/null || [ -e "$f" ] || { why="its place in line is gone from $d"; break; }
    [ "$state" != held ] || break
    waited=$((SECONDS - asked))
    if [ "$waited" -ge "$say" ]; then
      lem_cores_who "$d"
      echo "==> $what: waiting for cores ($least), for $waited s: $REPLY" >&2
      lem_wait_note "$waited" "$REPLY" cores
      say=$((waited + 60))
      # The containers of runs that are gone go on computing.
      lem_sweep
    fi
    if [ "$waited" -ge "$LEM_HOST_WAIT" ] && ! lem_cores_has "$d"; then why="nothing came free in $waited s"; break; fi
    if [ "$SECONDS" -ge "$look" ]; then
      lem_cores_deal "$d" || why="$d/cores.lock cannot be taken"
      lem_cores_next_look "$d"
      look=$REPLY
    fi
    sleep 0.3
  done
  lem_wait_over
  if [ -n "$why" ]; then
    lem_cores_give
    LEM_CORES_GOT="$least"
    lem_cores_cap
    echo "lem: $what: going on uncounted, with $least cores: $why" >&2
    return 0
  fi
  # What it is held to from here on, and so what it asks for again.
  LEM_CORES_GOT="$n" LEM_CORES_ASKED=("$what" "$n" "$n")
  lem_cores_cap
  [ "$say" = 5 ] || echo "==> $what: has $n cores after $((SECONDS - asked)) s" >&2
}

# lem_cores_next_look DIR: when to count again, in REPLY. A count serves
# everyone and takes longer the more there are, so those that wait take turns:
# as many counts a minute for a hundred of them as for a few.
lem_cores_next_look() {
  local waiting
  mapfile -t waiting < <(grep -ls '^waiting|' "$1"/part.*)
  REPLY=$((SECONDS + LEM_CORES_LOOK + RANDOM % (LEM_CORES_LOOK * ${#waiting[@]} + 1)))
}

lem_cores_give() { # [SHARE], which is empty for a part that went on uncounted
  local f="${1-$LEM_CORES_SHARE}"
  [ -n "$f" ] || return 0
  LEM_CORES_SHARE=
  lem_cores_deal "${f%/*}" "$f" || rm -f -- "$f"
}

# lem_cores_has DIR: this run holds a part already, so what it waits for is
# one more.
lem_cores_has() { grep -qsF "|${LEM_CORES_RUN:-$LEM_RUN}|" < <(grep -hs '^held|' "$1"/part.*); }

# lem_cores_deal DIR [FILE [LINE]]: one count of the machine, under the lock,
# after LINE is written to FILE, or without one FILE is removed. Files of gone
# processes are removed, and what is free goes to those next in line. Exit 2:
# that could not be done.
lem_cores_deal() {
  local d="$1" f id state ticket want least run what checkout best k n limit total=0
  local -A held=() line=()
  { exec 8>>"$d/cores.lock"; } 2>/dev/null || return 2
  flock --timeout 10 8 || { exec 8>&-; return 2; }
  if [ -n "${3:-}" ]; then
    { printf '%s\n' "$3" >"$2"; } 2>/dev/null || { exec 8>&-; return 2; }
  elif [ -n "${2:-}" ]; then
    rm -f -- "$2" 8>&-
  fi
  for f in "$d"/part.*; do
    [ -e "$f" ] || continue
    IFS=. read -r -a id <<<"${f##*/}"
    # Of another boot, or a process that has ended or whose number is another's
    # by now. Those of another process namespace cannot be seen from here.
    if [ "${id[1]:-}" != "${LEM_RUN%%/*}" ] || lem_run_gone "${id[1]}/${id[2]:-}/${id[3]:-}/${id[4]:-}"; then
      rm -f -- "$f" 8>&-
      continue
    fi
    [ "${id[1]}/${id[2]}" = "${LEM_RUN%/*/*}" ] || continue
    IFS='|' read -r state ticket want least run what checkout <"$f" || continue
    if [ "$state" = held ]; then
      total=$((total + want)) held[$run]=1
    else
      line[$f]="$ticket|$want|$least|$run|$what|$checkout"
    fi
  done
  while [ "${#line[@]}" -gt 0 ]; do
    best=""
    for f in "${!line[@]}"; do
      IFS='|' read -r ticket _ _ run _ <<<"${line[$f]}"
      printf -v k '%s%020d%s' "${held[$run]:-0}" "$ticket" "$f"
      if [ -z "$best" ] || [[ "$k" < "$best" ]]; then best="$k"; fi
    done
    f="${best:21}"
    IFS='|' read -r ticket want least run what checkout <<<"${line[$f]}"
    limit="$LEM_CORES_ALL" n="$want"
    [ "${best:0:1}" = 0 ] || limit=$((limit - LEM_CORES_KEPT))
    [ $((total + n)) -le "$limit" ] || n=$((limit - total))
    if [ "$n" -lt "$least" ]; then
      # A part larger than the machine has it to itself.
      [ "$total" = 0 ] || break
      n="$least"
    fi
    # Not over the old line: a full disk would leave neither.
    { printf '%s\n' "held|${EPOCHREALTIME//[!0-9]/}|$n|$least|$run|$what|$checkout" >"$d/cores.new" && mv -- "$d/cores.new" "$f" 8>&-; } 2>/dev/null || break
    total=$((total + n)) held[$run]=1
    unset 'line[$f]'
  done
  exec 8>&-
}

# lem_cores_who DIR: what is taken and by whom, in REPLY.
lem_cores_who() {
  REPLY="$(cat "$1"/part.* 2>/dev/null | awk -F'|' -v all="$LEM_CORES_ALL" '
    $1 == "held" {t += $3; h[$6 " of " $7] += $3}
    $1 == "waiting" {w++}
    END {
      printf "%d of %d are taken", t, all
      for (;;) {
        m = ""
        for (k in h) if (m == "" || h[k] > h[m] || (h[k] == h[m] && k < m)) m = k
        if (m == "" || ++i > 5) break
        printf "%s%s %d", (i == 1 ? " (" : ", "), m, h[m]
        delete h[m]
      }
      printf "%s; %d waiting", (i ? ")" : ""), w
    }')" || true
}

# lem_dashboard_run DOCKER-RUN-ARGS...: the dashboard's check, its test workers
# as many as the cores it got, one left for the command that starts them.
lem_dashboard_run() {
  local want="$LEM_CORES" rc=0
  [ "$want" -le 16 ] || want=16
  lem_cores_take dashboard "$want" 8 || return 1
  docker run --rm --network none --cpus "$LEM_CORES_CAP" --env VITEST_MAX_WORKERS="$((LEM_CORES_GOT > 1 ? LEM_CORES_GOT - 1 : 1))" "$@" || rc=$?
  lem_cores_give
  return "$rc"
}
