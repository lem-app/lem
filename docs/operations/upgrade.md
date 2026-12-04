# Upgrades and rollback (ADR-0006 §3.7, §9.2)

Two kinds of change reach an instance: a new **lem-control** (a release), and new **pinned images**
(nginx, coturn, lego: `deploy/pins.env`). Both happen in the maintenance window (Sunday 03:00
Pacific, `LEM_MAINTENANCE_CALENDAR`) unless a CVE says sooner, and both pass the gates first.

## The gates, before anything is deployed

On the commit to deploy, in a checkout (never on an instance):

```sh
scripts/go-test.sh && scripts/e2e.sh && scripts/bundle-test.sh
```

`scripts/bundle-test.sh` runs the same compose files, scripts, images and configuration templates
the instances will run. A coturn bump also re-runs the credential-expiry measurement (H3,
`E2E_CONTROL_CONFIG=control-ttl1m.json LEM_E2E_TURN_MEASURE=12 E2E_LANES=probe scripts/e2e.sh`,
[`coturn.md`](coturn.md)).

## Getting an image onto the instance

ADR-0005 ships no image (its Q7): a release carries the signed, reproducible control-plane tarball
`lem-control_V_linux_amd64.tar.gz` (the binary, the dashboard build, the frame runtime). The image
is made from that tarball on the workstation, after the whole release has verified against the key
set the release's own commit pins, and carried over as a tar:

```sh
git checkout v0.1.0                              # a clean checkout of the release's tag
gh release download v0.1.0 --repo lem-app/lem --dir /tmp/lem-v0.1.0
deploy/bin/lem-build-image --release /tmp/lem-v0.1.0 /tmp/lem-control-v0.1.0.tar.gz
#   lem-build-image: release v0.1.0 (commit ...), verified and signed; manifest sha256 ...
#   image id here: sha256:d5b0...         <- this machine's image store only: not for lem.env
#   /tmp/lem-control-v0.1.0.tar.gz sha256 9e7a...   <- the identity to check on the instance
scp /tmp/lem-control-v0.1.0.tar.gz ubuntu@CP_IP:/tmp/
# then, on the instance:
echo "9e7a...  /tmp/lem-control-v0.1.0.tar.gz" | sha256sum -c      # must say OK; stop otherwise
gunzip -c /tmp/lem-control-v0.1.0.tar.gz | sudo docker load
#   Loaded image ID: sha256:1580...       <- the value for LEM_CONTROL_IMAGE in /etc/lem/lem.env
sudo docker image inspect --format '{{index .Config.Labels "org.lem.release.manifest-sha256"}}' sha256:1580...
#   the manifest sha256 lem-build-image printed (a source build: org.opencontainers.image.revision)
rm /tmp/lem-control-v0.1.0.tar.gz
```

**Which identity to compare.** Not the image id: Docker's classic image store and its containerd
image store (Docker 29's default on a fresh install) give the same image different ids (first
deployment, 2026-11-29: built as `sha256:d5b0647e…` on the workstation, loaded as
`sha256:1580f97e…` on the instance, where the workstation's id does not exist). The operator checks
the tar's SHA-256, which `lem-build-image` printed, on the instance before `docker load`, and pins
the id `docker load` prints there; the label check ties that id to the release (the manifest hash
the verification checked). Whether `lem-build-image` could print an id that is the same in both
stores (an OCI export, the manifest digest) is **not verified**: this repository's tests run on the
classic store only, and nothing here relies on it.

`--release` builds `deploy/control/Dockerfile.release`: `lem-release verify -pinned` over the whole
directory (the manifest and `install.sh` signed by a pinned key with the release's trusted comments,
every file with its signed size and hash, every engine tarball pinning that key), then the release's
own `lem-control` and `share/` copied into the image, unchanged; the image's labels and
`/usr/share/doc/lem-control/RELEASE` record the version, commit and manifest hash. An unsigned,
wrongly signed or altered release fails the build and nothing is written; so does a release not
signed by the release key (`7203A5CFE7822481`, the key ceremony of 2026-11-29,
`docs/release/README.md` §1), and a checkout that is
not the release's commit, or whose tag `vX.Y.Z` (fetched: `git fetch --tags`) names another commit.
Both modes build for `linux/amd64` (the instances'), whatever the workstation is: an arm64 laptop
needs no emulation, since nothing runs inside the target image while it is built.

**The release notes record** the tag and commit, the manifest's SHA-256 (or "built from source at
<commit>, not from the signed release"), the tar's SHA-256, and the id `docker load` printed on the
instance: the `LEM_CONTROL_IMAGE` in force.

**The fallback**, when no signed release exists yet (before v0.1.0 is published) or for a test build:
`deploy/bin/lem-build-image /tmp/lem-control-<commit>.tar.gz` (no `--release`) builds lem-control
from source (`deploy/control/Dockerfile`). It wants a tagged checkout, and before v0.1.0
no release tag exists, so the first deployment built an untagged, clean commit with
`LEM_ALLOW_UNTAGGED=1 deploy/bin/lem-build-image /tmp/lem-control-<commit>.tar.gz` (first
deployment, 2026-11-29). That image is **not the signed artifact**: another, unsigned build of the
binary and the dashboard, labelled `org.lem.release.signed="no: built from source"`. When it is
deployed, the release notes say "lem-control image built from source at <commit>, not from the
signed release". It is carried over and loaded the same way: the tar's SHA-256, then the id
`docker load` prints.

Compose refuses to start an image id that is not loaded (`pull_policy: missing` cannot pull an
id), so a wrong `LEM_CONTROL_IMAGE` fails at `lem-up`, never silently.

## Upgrading lem-control

1. The image is loaded on the instance (above: the tar's SHA-256 checked first) and the id
   `docker load` printed there recorded.
2. A snapshot, named for the release with hyphens (`lem-cp-pre-v0-1-3` for v0.1.3, as every
   upgrade so far):
   `aws lightsail create-instance-snapshot --instance-name lem-cp --instance-snapshot-name lem-cp-pre-v0-1-3 --tags key=project,value=lem`;
   wait until `get-instance-snapshot` says `available` (about a minute and a half on 2026-12-01).
3. On the CP instance, keep a copy of the variables file (`sudo cp -p /etc/lem/lem.env
   /etc/lem/lem.env.pre-v0.1.3`), bring the bundle to the same tag if it changed (`git archive … |
   tar`, as in [`deploy.md`](deploy.md) "Provisioning"; keep `/etc/lem` as it is; check `git diff
   --diff-filter=D --name-only vOLD vNEW` first: extracting over `/opt/lem` removes no file a
   release deleted), set `LEM_CONTROL_IMAGE=sha256:…` in `/etc/lem/lem.env`, and `sudo
   /opt/lem/deploy/bin/lem-up`. Compare the new `deploy/lem.env.example` with the old one: a new
   variable is absent from a `lem.env` made earlier, and takes its default there.
   Compose recreates `control`, and `nginx` when its configuration changed (v0.1.3 did both;
   `lem-up` then restarts `control` once more, to read the rendered `control.json`). Its
   `stop_grace_period` (30 s) lets `Hub.Close` send 4000 to every socket and the HTTP server
   drain (ADR-0006 §9.2). Every open tab reconnects once, without a click; terminals keep working
   meanwhile.
4. Check: `curl https://app.lem.gg/healthz`, `docker logs --since 5m lem-cp-control-1` (no error;
   the `control core ready` line shows the same `kid` as before: an upgrade never changes the key),
   a sign-in and a terminal.
5. **The TURN instance**, right after: bring its bundle to the same tag (as in step 3, with its own
   `lem.env.pre-…` copy), and with a relay allowance (deploy.md "The relay allowance": the meter
   runs the lem-control image) load the same tar there (the SHA-256 checked first), set its
   `LEM_CONTROL_IMAGE` to the id `docker load` printed **there**, and `sudo
   /opt/lem/deploy/host/provision.sh` (it lists anything missing), then `sudo
   /opt/lem/deploy/bin/lem-up`. Compose recreates `meter`, and `coturn` only if its configuration
   changed (every relayed tab then reconnects once). While the meter restarts the CP gets no report
   for a few seconds, far under the 60 s after which it fails closed. Check as deploy.md "The relay
   allowance" step 3 does. Do both hosts in one window.

The CP upgrades first; engines may lag one release (ADR-0005 §4.2), except across v0.1.4 (below).

## Rolling back

- **Before any migration ran** (the new release has no new migration, or step 4 failed before it
  started serving): set `LEM_CONTROL_IMAGE` back to the previous id and `lem-up` (or put back
  `/etc/lem/lem.env.pre-<version>`), on the TURN instance too if step 5 ran. The previous image is
  still loaded: `docker image ls -a --no-trunc` (a loaded image has no tag, so a plain `docker
  image ls` leaves it out), or `docker image inspect <id>`. Every release's image stays loaded
  (about 190 MB each) until removed by hand (`docker image rm <id>`, never a prune).
- **After a new migration ran**: an older binary refuses a newer database (ADR-0002 L22), by
  design. Roll back by restoring the pre-upgrade snapshot from step 2, exactly as
  [`backup-restore.md`](backup-restore.md) restores (the restore flag, `lem-restore` naming the
  removals made since the upgrade, then the static IP). Everything since the snapshot is lost, so
  decide within the maintenance window.

Release notes say whether a release migrates. Delete the pre-upgrade snapshot a week after a
successful upgrade.

## Upgrading to v0.1.4

v0.1.4 renames the software on each machine to Lem Engine: the command, the service, the macOS
job, the files it writes, the control endpoint and the database columns. There is no alias for the
old names, and a v0.1.3 machine and a v0.1.4 control plane do not talk to each other.

**Control plane (operators).** Upgrade it first, as "Upgrading lem-control" says.

- The release migrates the database. Migration 12 renames `machines.agent_version` to
  `engine_version` and `enrollments.hint_agent_version` to `hint_engine_version`, and changes the
  audit reason `agent_rejected` to `engine_rejected`. Take the pre-upgrade snapshot (step 2;
  self-hosted: a `lem-backup` copy, [`backup-restore.md`](backup-restore.md)) before you start.
- There is no image-swap rollback: v0.1.3 refuses the migrated database. To go back, restore the
  copy ("Rolling back", after a new migration ran).
- Nothing to change in `lem.env`, `control.json` or nginx: nginx proxies `/v1/` by prefix, so the
  new endpoint `/v1/engine/control` needs no change (only a comment in the template changed).

**Machines still on v0.1.3**, once the control plane is v0.1.4: the engine dials the retired
`/v1/agent/control` and gets a 404. `lem status` shows the control channel disconnected
(`control: dial: websocket: bad handshake`); the engine retries with its backoff, up to every 60 s,
indefinitely; the dashboard shows the machine offline. Nothing on the machine is lost and nothing
crashes. A machine reachable only through Lem is out of reach from the control plane's upgrade
until its own: upgrade it right after the control plane, over SSH or at the machine.

**Upgrading a machine.** Run the installer again:

```sh
curl -fsSL https://lem.gg/install.sh | sh
```

`lem update` on v0.1.3 does not work for this release. It stops with "this release uses a newer
manifest format than this lem can read; install it by hand as its release notes say" and changes
nothing.

The installer:

- stops, disables and removes `lem-agent.service` (macOS: boots out `gg.lem.agent` and removes its
  plist), then installs and starts `lem-engine.service` (macOS: `gg.lem.engine`);
- keeps the enrollment, the device key and the engine's state, so the machine keeps its name and
  its place in the dashboard;
- leaves the terminal server and every open terminal running. It says "terminal server restart
  pending" because the tmux unit's comments changed: restart it when convenient
  (`lem update --restart-terminals`);
- refuses, and changes nothing, if you edited `lem-agent.service` yourself, and says how to move it
  aside.

Afterwards v0.1.3 is not a rollback target: `lem update --rollback` refuses it. On macOS, an engine
you had turned off in Login Items is started (the switch belonged to `gg.lem.agent`); turn `lem`
off there again if you want it off. `~/.local/state/lem/agent.log` (macOS) is the old log: delete
it when you like.

**Scripts and habits.**

- `lem agent run` is now `lem engine run`.
- Linux: `systemctl --user status lem-engine.service`, `journalctl --user -u lem-engine.service`.
- macOS: `launchctl print gui/$(id -u)/gg.lem.engine`; the log is
  `~/.local/state/lem/engine.log`, which `lem status` prints as `engine log:`.

## The monthly image bumps (pins.env)

Every month, and within 7 days of a CVE in coturn, nginx or the Go toolchain:

1. In a checkout, update each line of `deploy/pins.env` (and `deploy/test/test-pins.env`): the
   new version tag and its index digest, from
   `docker buildx imagetools inspect <repository>:<tag>` (the `Digest:` line). Dependabot cannot see
   these lines (they are not `FROM` literals), so this is by hand. The Go, Node and Debian lines
   rebuild lem-control: that is a lem-control release.
2. The gates above, then commit.
3. On each instance, the bundle at the new commit, then `sudo /opt/lem/deploy/bin/lem-up`. Compose
   recreates only the containers whose image changed. A coturn restart ends every relayed session
   (the dashboard reconnects); an nginx restart drops connections for a second.
4. lego's image is used from the next `lem-renew` on; nothing to restart.

OS packages are not images: unattended upgrades install Ubuntu's security updates and Docker's
updates daily (no reboot; `live-restore` keeps the containers through a `docker-ce` upgrade), and
`lem-maintenance` reboots in the window only when `/var/run/reboot-required` exists.
