# Upgrades and rollback

Two kinds of change reach an instance: a new **lem-control** (a release), and new **pinned images**
(nginx, coturn, lego: `deploy/pins.env`). Both happen in the maintenance window
(`LEM_MAINTENANCE_CALENDAR`) unless a CVE says sooner, and both pass the gates first.

## The gates, before anything is deployed

On the commit to deploy, in a checkout (never on an instance):

```sh
scripts/go-test.sh && scripts/e2e.sh && scripts/bundle-test.sh
```

A coturn bump also re-runs the credential-expiry measurement
([`coturn.md`](coturn.md), "Sessions longer than the credential").

## Getting an image onto the instance

Releases ship no image: it is built from the signed release on the workstation and carried over as a tar:

```sh
git checkout vX.Y.Z                              # a clean checkout of the release's tag
gh release download vX.Y.Z --repo lem-app/lem --dir /tmp/lem-vX.Y.Z
deploy/bin/lem-build-image --release /tmp/lem-vX.Y.Z /tmp/lem-control-vX.Y.Z.tar.gz
#   lem-build-image: release vX.Y.Z (commit ...), verified and signed; manifest sha256 ...
#   image id here: sha256:d5b0...         <- this machine's image store only: not for lem.env
#   /tmp/lem-control-vX.Y.Z.tar.gz sha256 9e7a...   <- the identity to check on the instance
scp /tmp/lem-control-vX.Y.Z.tar.gz ubuntu@CP_IP:/tmp/
# then, on the instance:
echo "9e7a...  /tmp/lem-control-vX.Y.Z.tar.gz" | sha256sum -c      # must say OK; stop otherwise
gunzip -c /tmp/lem-control-vX.Y.Z.tar.gz | sudo docker load
#   Loaded image ID: sha256:1580...       <- the value for LEM_CONTROL_IMAGE in /etc/lem/lem.env
sudo docker image inspect --format '{{index .Config.Labels "org.lem.release.manifest-sha256"}}' sha256:1580...
#   the manifest sha256 lem-build-image printed (a source build: org.opencontainers.image.revision)
rm /tmp/lem-control-vX.Y.Z.tar.gz
```

**Which identity to compare.** Not the image id: Docker's classic and containerd image stores give
the same image different ids. Check the tar's SHA-256 on the instance before `docker load`, and pin
the id `docker load` prints there; the label check ties that id to the release.

The build fails on a checkout that is not the release's commit, or whose tag `vX.Y.Z` (fetched:
`git fetch --tags`) names another commit.

**The release notes record** the tag and commit, the manifest's SHA-256 (or "built from source at
<commit>, not from the signed release"), the tar's SHA-256, and the id `docker load` printed on the
instance: the `LEM_CONTROL_IMAGE` in force.

**For a test build**, `deploy/bin/lem-build-image /tmp/lem-control-<commit>.tar.gz` (no `--release`)
builds lem-control from source (`deploy/control/Dockerfile`). It wants a tagged checkout; an
untagged, clean commit needs `LEM_ALLOW_UNTAGGED=1`. That image is **not the signed artifact**. It is
carried over and loaded the same way.

**Development builds of main** reach an instance by digest, through staging and `lem-promote`
([`staging.md`](staging.md)), not by this section.

## Upgrading lem-control

The control plane upgrades first; engines may lag one release.

1. Load the image on the instance (above) and record the id `docker load` printed there.
2. Take a snapshot, named for the release with hyphens (`lem-cp-pre-vX-Y-Z`):
   `aws lightsail create-instance-snapshot --instance-name lem-cp --instance-snapshot-name lem-cp-pre-vX-Y-Z --tags key=project,value=lem`;
   wait until `get-instance-snapshot` says `available`. Self-hosted: a `lem-backup` copy
   ([`backup-restore.md`](backup-restore.md)). A release that migrates the database cannot be
   rolled back without it.
   Migration 23 writes the database anew, so it needs free disk for two more copies of it: compare
   `sudo du -ch /var/lib/lem/control/control.db*` with `df -h /var/lib/lem/control`. The new image's
   `lem-admin` migrates too, as `lem-control` does. If either says that another process is reading the
   database, the migration is not done: end that process, and it runs at the next start.
3. On the CP instance, keep a copy of the variables file (`sudo cp -p /etc/lem/lem.env
   /etc/lem/lem.env.pre-vX.Y.Z`), bring the bundle to the same tag if it changed (`git archive … |
   tar`, as in [`deploy.md`](deploy.md) "Provisioning"; keep `/etc/lem` as it is; check `git diff
   --diff-filter=D --name-only vOLD vNEW` first: extracting over `/opt/lem` removes no file a
   release deleted), set `LEM_CONTROL_IMAGE=sha256:…` in `/etc/lem/lem.env`, and `sudo
   /opt/lem/deploy/bin/lem-up`. Compare the new `deploy/lem.env.example` with the old one: a new
   variable is absent from a `lem.env` made earlier, and takes its default there.
   Every open tab reconnects once, without a click; terminals keep working meanwhile.
4. Check: `curl https://app.example.org/healthz`, `docker logs --since 5m lem-cp-control-1` (no error;
   the `control core ready` line shows the same `kid` as before: an upgrade never changes the key),
   a sign-in and a terminal.
5. **The TURN instance**, right after, in the same window:
   - `sudo systemctl stop lem-selfcheck.timer`, then wait until `systemctl is-active
     lem-selfcheck.service` prints `inactive`: a self-check that reads a half-extracted bundle can
     stop coturn.
   - Bring its bundle to the same tag as in step 3, with its own `lem.env.pre-…` copy. With a relay
     allowance (the meter runs the lem-control image), load the same tar there (the SHA-256 checked
     first) and set its `LEM_CONTROL_IMAGE` to the id `docker load` printed **there**.
   - `sudo /opt/lem/deploy/host/provision.sh`: it lists anything missing, loads the bundle's firewall
     rules and then starts `lem-selfcheck.timer` again.
   - `sudo /opt/lem/deploy/bin/lem-selfcheck status` says `host firewall: ok` and shows no `firewall
     stop: holding`. If not, `sudo systemctl reload-or-restart lem-nftables` and look again.
   - `sudo /opt/lem/deploy/bin/lem-up`. If `deploy/coturn` or `deploy/turn/coturn-entrypoint.sh`
     changed and `sudo docker ps` shows coturn was not recreated, `sudo docker restart
     lem-turn-coturn-1`, unless the byte stop holds: compose does not compare bind-mounted files.
     When coturn restarts, every relayed tab reconnects once.
   - `systemctl is-active lem-selfcheck.timer` prints `active`. If `provision.sh` failed, start the
     timer by hand only once `lem-selfcheck status` says `host firewall: ok`.
   - Check the relay as [`coturn.md`](coturn.md) "Checking it" does and, with a relay allowance, as
     [`deploy.md`](deploy.md) "The relay allowance" step 3 does.

## Rolling back

- **Before any migration ran** (the new release has no new migration, or step 4 failed before it
  started serving): set `LEM_CONTROL_IMAGE` back to the previous id and `lem-up` (or put back
  `/etc/lem/lem.env.pre-<version>`), on the TURN instance too if step 5 ran. The previous image is
  still loaded: `docker image ls -a --no-trunc` (a loaded image has no tag, so a plain `docker
  image ls` leaves it out), or `docker image inspect <id>`. Every release's image stays loaded
  (about 190 MB each) until removed by hand (`docker image rm <id>`, never a prune).
- **After a new migration ran**: an older binary refuses a newer database, by
  design. Roll back by restoring the pre-upgrade snapshot from step 2, exactly as
  [`backup-restore.md`](backup-restore.md) restores (the restore flag, `lem-restore` naming the
  removals made since the upgrade, then the static IP). Everything since the snapshot is lost, so
  decide within the maintenance window. Migration 25 (access between machines) is no exception: going
  back from it is such a restore, after which every machine raises an alert that it may be a copy. A
  release with access between machines then holds each machine's until its owner has confirmed it
  ([`backup-restore.md`](backup-restore.md)).
- **Pages still open from the newer release** keep its dashboard, and can send fields the older
  control plane refuses (400): they cannot connect again until they are reloaded.
- **Once a lock has passkey names**, a dashboard from before them cannot read it. A browser that has
  unlocked says that it cannot read its Lock data, and reloading does not help: put the release with
  names back. The machines keep their locks meanwhile.

Release notes say whether a release migrates. Delete the pre-upgrade snapshot a week after a
successful upgrade.

## A machine back on an older release

A newer release can write a file on the machine in a format that an older one does not read, and the older one then
lets nobody in. `lem update --rollback` checks the files first and refuses to go back to such a release; an older
program put in place by hand does not. v0.3.3 and older cannot read these two:

| File, in Lem's state folder | Written in the new format once | What v0.3.3 does with it |
|---|---|---|
| `state.json`, format 4 | the machine has a service, or access to one | Refuses every connection, terminals too. The machine is online, and the dashboard says it cannot be opened until Lem is updated on it |
| `lock.json`, format 3 | your passkey signed a list of the machines in your network | Lets nobody in until `lem lock off` is run on that machine |

The newer release, put back, reads both as they were, and nothing is lost: update the machine rather than turn its
Lock off.

## Machines on v0.1.x or v0.2.0-rc.1

`lem update` there refuses current releases ("this release uses a newer manifest format than this
lem can read") and changes nothing; the dashboard shows such machines the install line instead. Run
it on the machine, outside a Lem terminal:

```sh
curl -fsSL https://lem.gg/install.sh | sh
```

Self-hosted: the same line you installed with. The machine stays enrolled.

The installer refuses a machine on v0.1.3 or older and leaves its installation as it was. Such a
machine is offline, so it needs another way in (SSH, a console). Install v0.2.3 on it first
(`--version v0.2.3` on the install line), then update from there.

**The install ends the shells still open in Lem there.** Once the new engine passes its health
check, the old terminal server (the `lem-tmux` service; on macOS the `gg.lem.tmux` job) is stopped
and its files removed. If the health check fails, the old version comes back with its terminal
server untouched. `lem update --rollback` to such a version needs tmux 3.2 or later installed, and
is refused before anything changes without it.

## The monthly image bumps (pins.env)

Every month, and within 7 days of a CVE in coturn, nginx or the Go toolchain:

1. In a checkout, update each line of `deploy/pins.env` (and `deploy/test/test-pins.env`): the
   new version tag and its index digest, from
   `docker buildx imagetools inspect <repository>:<tag>` (the `Digest:` line). Dependabot cannot see
   these lines, so this is by hand. The Go, Node and Debian lines
   rebuild lem-control: that is a lem-control release.
2. The gates above, then commit.
3. On each instance, the bundle at the new commit, then `sudo /opt/lem/deploy/bin/lem-up`. A coturn restart ends every relayed session
   (the dashboard reconnects); an nginx restart drops connections for a second.
4. lego's image is used from the next `lem-renew` on; nothing to restart.

OS packages are not images: unattended upgrades install Ubuntu's security updates and Docker's
updates daily (no reboot; `live-restore` keeps the containers through a `docker-ce` upgrade), and
`lem-maintenance` reboots in the window only when `/var/run/reboot-required` exists.
