#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2025 Lem
# Sourced by scripts/test/harness-test.sh; not run alone.

# On a GitHub-hosted runner the daemon asks a cache of Docker Hub first. It
# restarts the daemon, so it must never happen on anyone's own machine, and
# its failure must leave the daemon as it was and the build going on.
HM=/work/hub-mirror
mkdir -p "$HM"
# The fake sudo holds the daemon's configuration in $FAKE/daemon.json.
cat >"$HM/sudo" <<'EOF'
#!/usr/bin/env bash
F=/work/fake
echo "sudo $*" >>"$F/calls"
case "$*" in
  "cat /etc/docker/daemon.json") cat "$F/daemon.json" ;;
  "dockerd --validate "*) [ ! -e "$F/invalid" ] ;;
  "install -m 0644 "*" /etc/docker/daemon.json") cp "$4" "$F/daemon.json" ;;
  "systemctl restart docker")
    if [ -e "$F/no_start" ] && grep -q registry-mirrors "$F/daemon.json"; then exit 1; fi
    jq -c '."registry-mirrors"' "$F/daemon.json" >"$F/mirrors" ;;
  "systemctl reset-failed docker") ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$HM/sudo"
HM_CONF='{"cgroup-parent":"/actions_job"}'
hm_reset() {
  fake_reset
  echo 'Driver: docker' >"$FAKE/driver"
  echo "$HM_CONF" >"$FAKE/daemon.json"
}
hm_run() { # [VAR=value...]: lem_builder as a script calls it on a hosted runner
  env -u LEM_BUILDER -u LEM_BUILDER_OWN -u LEM_HUB_MIRROR PATH="$HM:$PATH" \
    GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted "$@" \
    bash -c 'set -euo pipefail; . scripts/lib/build.sh; lem_builder' 2>"$FAKE/err"
}
hm_restarts() { grep -c '^sudo systemctl restart' "$FAKE/calls" || true; }
hm_conf() { jq -c . "$FAKE/daemon.json"; }

hm_reset
check "hub mirror: a hosted runner's build goes on" hm_run
check "hub mirror: its daemon asks the cache first, its other settings kept" \
  test "$(hm_conf)" = '{"cgroup-parent":"/actions_job","registry-mirrors":["https://mirror.gcr.io"]}'
hm_run
check "hub mirror: the daemon is restarted once, however many builds follow" test "$(hm_restarts)" = 1

hm_reset
rm "$FAKE/daemon.json"
hm_run
check "hub mirror: a daemon with no configuration file gets one" test "$(hm_conf)" = '{"registry-mirrors":["https://mirror.gcr.io"]}'

for e in GITHUB_ACTIONS= RUNNER_ENVIRONMENT= RUNNER_ENVIRONMENT=self-hosted LEM_HUB_MIRROR=0; do
  hm_reset
  hm_run "$e"
  check "hub mirror: the daemon is left alone with $e" bash -c '! grep -q "^sudo" "$1"' _ "$FAKE/calls"
done
hm_reset
echo c1 >"$FAKE/ps_ids"
check "hub mirror: no restart under running containers, and the build goes on" \
  bash -c '"$@" && ! grep -q "^sudo" /work/fake/calls' _ env PATH="$HM:$PATH" GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted \
  bash -c 'unset LEM_BUILDER; . scripts/lib/build.sh; lem_builder 2>/dev/null'

hm_reset
: >"$FAKE/invalid"
check "hub mirror: a configuration the daemon refuses is not used, and the build goes on" hm_run
check "hub mirror: that daemon is not touched" test "$(hm_conf) $(hm_restarts)" = "$HM_CONF 0"
hm_reset
: >"$FAKE/no_start"
check "hub mirror: a daemon that does not come back with it fails no build" hm_run
check "hub mirror: that daemon is started again as it was" test "$(hm_conf) $(hm_restarts)" = "$HM_CONF 2"

# A builder of Lem's own: a release's never, the clean script's test by asking.
hm_reset
rm "$FAKE/driver"
hm_run LEM_BUILDER_OWN=1
check "hub mirror: a release's builder has no mirror, nor its daemon" \
  bash -c 'test -s "$1/buildkitd" && ! grep -q mirror "$1/buildkitd" && ! grep -q "^sudo" "$1/calls"' _ "$FAKE"
hm_run LEM_BUILDER_OWN=1 LEM_HUB_MIRROR=1
check "hub mirror: a builder of Lem's own that asks for it has it" grep -qxF '  mirrors = ["mirror.gcr.io"]' "$FAKE/buildkitd"
check "hub mirror: no release script asks for it" \
  bash -c '! grep -l LEM_HUB_MIRROR scripts/release-*.sh .github/workflows/*.yml'
check "hub mirror: a published release is verified without it" \
  grep -qxF '[ -z "$SHIPPED" ] || LEM_HUB_MIRROR=0' scripts/installer-test.sh

# The runner's own Docker Hub account: not used, a release's build included.
hm_reset
hm_run
check "hub login: a hosted runner's pulls use no account" grep -qx "logout" "$FAKE/calls"
hm_reset
hm_run LEM_BUILDER_OWN=1
check "hub login: nor do a release's" grep -qx "logout" "$FAKE/calls"
for e in GITHUB_ACTIONS= RUNNER_ENVIRONMENT= RUNNER_ENVIRONMENT=self-hosted; do
  hm_reset
  hm_run "$e"
  check "hub login: the sign-in is left alone with $e" bash -c '! grep -q "logout" "$1"' _ "$FAKE/calls"
done
# These build without lem_builder.
check "hub login: both jobs that publish main sign out too" test "$(grep -cx ' *docker logout' .github/workflows/publish-main.yml)" = 2
check "hub login: the published release's check signs out before it builds" \
  bash -c 'grep -B1 "^ *docker buildx build" "$1" | grep -q "^ *docker logout "' _ .github/workflows/release-verify.yml
