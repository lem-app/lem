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

Until ADR-0005 publishes `ghcr.io/lem-app/lem-control:V`, the image is built from the release tag
on the workstation and carried over:

```sh
git checkout v0.1.0
deploy/bin/lem-build-image /tmp/lem-control-v0.1.0.tar.gz
#   LEM_CONTROL_IMAGE=sha256:4f1c...      <- the value for lem.env, and for the release notes
gunzip -c /tmp/lem-control-v0.1.0.tar.gz | ssh ubuntu@CP_IP sudo docker load
#   Loaded image ID: sha256:4f1c...       <- must be the same id
```

The id is the image's content digest: `docker load` of a different image prints a different id,
and compose refuses to start an image id that is not loaded (`pull_policy: missing` cannot pull an
id). Once the registry image exists, `LEM_CONTROL_IMAGE=ghcr.io/lem-app/lem-control:V@sha256:<the
manifest's digest>` works the same way, verified against ADR-0005's signed manifest first.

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
