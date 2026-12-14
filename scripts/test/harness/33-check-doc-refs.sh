#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# ---------------------------------------------------------------------------
# Harness tests, section 33: check-doc-refs.
# Sourced by scripts/test/harness-test.sh; not run alone.
# ---------------------------------------------------------------------------

# ---- 33. scripts/check-doc-refs.sh: the runbooks name what the tree has ----------------
# DIR mode over a planted tree: a deploy script, a compose file, a unit, a
# lem.env.example, the Go that handles lem, lem-control and lem-admin, and
# one runbook whose every reference resolves. Each case then adds one
# dangling reference and watches the check fail on that line.
T=/tmp/ht/docrefs
plant() { mkdir -p "$T/$(dirname "$1")" && printf '%s\n' "$2" >"$T/$1"; }
docrefs_tree() {
  rm -rf "$T"
  plant deploy/bin/lem-common.sh 'lem_load() { lem_need LEM_ROLE "^(cp|turn)$" "cp or turn"; }'
  plant deploy/bin/lem-renew '#!/usr/bin/env bash
# --gone: named in a comment only, which handles nothing
case "${1:-}" in --fresh) fresh=1 ;; esac'
  plant deploy/bin/lem-selfcheck '#!/usr/bin/env bash
case "${1:-check}" in
  check) ;;
  status) echo ok ;;
esac'
  plant deploy/bin/lem-admin '#!/usr/bin/env bash
exec docker compose run --rm admin "$@"'
  plant deploy/control/compose.yaml 'name: lem-cp
services:
  control:
    image: x
  admin:
    profiles: [admin]'
  plant deploy/host/systemd/lem-stack.service '[Service]'
  plant deploy/lem.env.example '# The role.
LEM_ROLE=cp'
  plant deploy/bin/lem-promote '# pulls ghcr.io/lem-app/lem-control:main-<commit>'
  plant scripts/e2e.sh '#!/usr/bin/env bash
case "$1" in --lane) ;; esac'
  plant internal/cp/admin/admin.go 'var commands = map[string]cmd{"allow": {}, "list": {}, "entitle": {}}
const note = "--note"'
  plant cmd/lem-control/main.go 'if os.Args[1] == "admin" {}'
  plant cmd/lem/main.go 'switch args[0] { case "status": case "install", "update": }
fs.Bool("rollback", false, "")'
  plant install.sh 'case "$1" in --cp) ;; esac'
  plant docs/operations/run.md '# Running it

See [the bundle](../../deploy/control/compose.yaml) and `deploy/bin/lem-renew`.

```sh
sudo /opt/lem/deploy/bin/lem-renew --fresh   # LEM_ROLE=cp
sudo lem-selfcheck status && sudo docker compose -p lem-cp --profile admin restart control
lem-admin allow google x@example.org
lem-admin entitle u_1 relay=1GB --note why
lem status && lem update --rollback
curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://cp.example
scripts/e2e.sh --lane probe
systemctl is-active lem-stack; journalctl -t lem --since today
```

`docker logs lem-cp-control-1`, `ghcr.io/lem-app/lem-control@sha256:...`, and look-alikes it
leaves alone: `/etc/docker/daemon.json`, `usermod -aG lem-admin ubuntu`, `lem-cp-pre-v0-1-3`,
Ubuntu'"'"'s `nftables.service`, a lone `--whatever`, and `lem-cp`.'
}
docrefs_tree
check "check-doc-refs: a runbook whose every reference resolves, with look-alikes, passes" \
  bash scripts/check-doc-refs.sh "$T"
dangling() { # name, line appended to the runbook
  docrefs_tree
  printf '%s\n' "$2" >>"$T/docs/operations/run.md"
  local n out rc=0
  n="$(wc -l <"$T/docs/operations/run.md")"
  out="$(bash scripts/check-doc-refs.sh "$T" 2>&1)" || rc=$?
  check "check-doc-refs: $1 fails, naming the file and line" \
    bash -c '[ "$1" = 1 ] && grep -q "^docs/operations/run.md:$2: " <<<"$3"' _ "$rc" "$n" "$out"
}
dangling "a deploy script that does not exist" 'Run `/opt/lem/deploy/bin/lem-rotate`.'
dangling "a scripts/ path that does not exist" 'Then [`scripts/gone.sh`](../../scripts/gone.sh).'
dangling "a relative link that leads nowhere" 'As [the other page](missing.md) says.'
dangling "a flag a deploy script names only in a comment" '`sudo /opt/lem/deploy/bin/lem-renew --gone`'
dangling "a flag a scripts/ script does not handle" '`scripts/e2e.sh --shard 2`'
dangling "a subcommand a deploy script does not handle" '`sudo lem-selfcheck seed 10`'
dangling "a bare lem-* command that is not in deploy/bin" '`sudo lem-rotate-keys`'
dangling "a lem-admin subcommand lem-control admin does not have" '`lem-admin purge u_1`'
dangling "a lem-control subcommand it does not have" '`docker run --rm img lem-control migrate`'
dangling "a flag the engine CLI does not have" '`lem update --force`'
dangling "an installer flag install.sh does not handle" '`curl -fsSL https://lem.gg/install.sh | sh -s -- --channel beta`'
dangling "a LEM_ name nothing reads" 'Set `LEM_NEVER_READ=1`.'
dangling "a lem-* unit deploy/ does not have" '`sudo systemctl restart lem-gone.timer`'
dangling "a unit named by journalctl -u that does not exist" '`journalctl -u lem-gone`'
dangling "a compose service the project lacks" '`sudo docker compose -p lem-cp restart nginx`'
dangling "a container of a service the project lacks" '`docker logs lem-cp-nginx-1`'
dangling "a compose project no compose file names" '`sudo docker compose -p lem-edge ps`'
dangling "a compose profile the project lacks" '`sudo docker compose -p lem-cp --profile meter stop`'
dangling "an image neither deploy/ nor a workflow names" '`docker pull ghcr.io/lem-app/lem-relay:1`'
docrefs_tree
plant deploy/bin/lem-up 'lem_need LEM_MAINTENANCE_CALENDAR "." "a calendar"'
out="$(bash scripts/check-doc-refs.sh "$T" 2>&1)" && rc=0 || rc=$?
check "check-doc-refs: a key the deploy scripts require that lem.env.example lacks fails" \
  bash -c '[ "$1" = 1 ] && grep -q "^deploy/lem.env.example:1: LEM_MAINTENANCE_CALENDAR: deploy/bin/lem-up requires it" <<<"$2"' _ "$rc" "$out"
rm -rf "$T"
