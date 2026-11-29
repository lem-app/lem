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
set the release's own commit pins, and carried over:

```sh
git checkout v0.1.0                              # a clean checkout of the release's tag
gh release download v0.1.0 --repo lem-app/lem --dir /tmp/lem-v0.1.0
deploy/bin/lem-build-image --release /tmp/lem-v0.1.0 /tmp/lem-control-v0.1.0.tar.gz
#   lem-build-image: release v0.1.0 (commit ...), verified and signed; manifest sha256 ...
#   LEM_CONTROL_IMAGE=sha256:4f1c...      <- the value for lem.env, and for the release notes
gunzip -c /tmp/lem-control-v0.1.0.tar.gz | ssh ubuntu@CP_IP sudo docker load
#   Loaded image ID: sha256:4f1c...       <- must be the same id
```

`--release` builds `deploy/control/Dockerfile.release`: `lem-release verify -pinned` over the whole
directory (the manifest and `install.sh` signed by a pinned key with the release's trusted comments,
every file with its signed size and hash, every agent tarball pinning that key), then the release's
own `lem-control` and `share/` copied into the image, unchanged; the image's labels and
`/usr/share/doc/lem-control/RELEASE` record the version, commit and manifest hash. An unsigned,
wrongly signed or altered release fails the build and nothing is written; so does a release not
signed by the release key (`7203A5CFE7822481`, the key ceremony of 2026-11-29, `docs/release/README.md` §1), and a checkout that is
not the release's commit, or whose tag `vX.Y.Z` (fetched: `git fetch --tags`) names another commit. The release notes record the tag, the manifest's SHA-256 and the image id.
Both modes build for `linux/amd64` (the instances'), whatever the workstation is: an arm64 laptop
needs no emulation, since nothing runs inside the target image while it is built.

**The fallback**, when no signed release exists yet (before v0.1.0 is published) or for a test build:
`deploy/bin/lem-build-image /tmp/lem-control-v0.1.0.tar.gz` (no `--release`) builds lem-control from
source (`deploy/control/Dockerfile`) in the same tagged checkout. That image is **not the signed
artifact**: another, unsigned build of the binary and the dashboard. When it is deployed, the
release notes say "lem-control image built from source at <commit>, not from the signed release".

The id is the image's content digest: `docker load` of a different image prints a different id,
and compose refuses to start an image id that is not loaded (`pull_policy: missing` cannot pull an
id).

## Upgrading lem-control

1. The image is loaded (above) and its id recorded.
2. A snapshot: `aws lightsail create-instance-snapshot --instance-name lem-cp --instance-snapshot-name lem-cp-pre-v0.1.1`;
   wait until `get-instance-snapshot` says `available`.
3. On the CP instance, bring the bundle to the same tag if it changed (`git archive … | tar`, as in
   [`deploy.md`](deploy.md) "Provisioning"; keep `/etc/lem` as it is), set
   `LEM_CONTROL_IMAGE=sha256:…` in `/etc/lem/lem.env`, and `sudo /opt/lem/deploy/bin/lem-up`.
   Compose recreates `control` only. Its `stop_grace_period` (30 s) lets `Hub.Close` send 4000 to
   every socket and the HTTP server drain (ADR-0006 §9.2). Every open tab reconnects once, without
   a click; terminals keep working meanwhile.
4. Check: `curl https://app.lem.gg/healthz`, `docker logs --since 5m lem-cp-control-1` (no error;
   the `control core ready` line shows the same `kid` as before: an upgrade never changes the key),
   a sign-in and a terminal.

The CP upgrades first; agents may lag one release (ADR-0005 §4.2).

## Rolling back

- **Before any migration ran** (the new release has no new migration, or step 4 failed before it
  started serving): set `LEM_CONTROL_IMAGE` back to the previous id and `lem-up`. The previous
  image is still loaded (`docker image ls --no-trunc`).
- **After a new migration ran**: an older binary refuses a newer database (ADR-0002 L22), by
  design. Roll back by restoring the pre-upgrade snapshot from step 2, exactly as
  [`backup-restore.md`](backup-restore.md) restores (the restore flag, `lem-restore` naming the
  removals made since the upgrade, then the static IP). Everything since the snapshot is lost, so
  decide within the maintenance window.

Release notes say whether a release migrates. Delete the pre-upgrade snapshot a week after a
successful upgrade.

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
