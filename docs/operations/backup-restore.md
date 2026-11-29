# Backups, the restore and the drill (ADR-0006 §9.1)

Availability as the owner accepted it (Q7): an RPO of 24 hours and an RTO of about 30 minutes, one
CP instance, no off-host audit record (Q11).

## What is copied, where, for how long

| What | How | Where | Kept |
|---|---|---|---|
| The CP instance's whole disk: the database (`/var/lib/lem/control/control.db` and its WAL), the permit-signing key, `/etc/lem` (lem.env, control.json, every secret), lego's account and certificates, the bundle, the container logs | Lightsail automatic snapshot, daily at 09:00 UTC ([`lightsail.md`](lightsail.md) step 11) | the AWS account, us-west-2 | the 7 newest (Lightsail's rule) |
| The same, before every upgrade | a manual snapshot, `aws lightsail create-instance-snapshot --instance-name lem-cp --instance-snapshot-name lem-cp-pre-<version>` ([`upgrade.md`](upgrade.md)) | the same | until the next upgrade has run a week; then `delete-instance-snapshot` |
| The TURN instance | nothing: it holds only its secret and certificate, and is rebuilt from the bundle ([`deploy.md`](deploy.md) "Provisioning") | — | — |
| Self-hosters: the CP's data directory without the permit key | `sudo /opt/lem/deploy/bin/lem-backup /root/lem-<date>.tar`, with lem-control frozen for a second (`docker compose pause`) | wherever you copy it, mode 0600 | your choice |

A snapshot is crash-consistent, which SQLite in WAL mode with `synchronous(FULL)` is built to
survive; the drill checks it (`lem-admin check`). Snapshots hold every secret: treat access to them
as access to the instance. `lem-backup`'s tar holds every account, machine and allowlist entry but no
permit key (a restore makes a fresh one; the key is never copied off the host, ADR-0006 §6) and no
secret (keep `/etc/lem` yourself, as you copied it in).

**What a restore loses.** Everything after the snapshot: sign-ins (everyone signs in again anyway,
step 3), machines enrolled since (they get 4001 and enroll again), and **removals and key
replacements made since**: the restored database still trusts those machines' keys. Nothing records
them off the host (Q11), so the owner re-applies the ones he knows of (step 5) and, after every
restore, asks each alpha user to re-check their machine list.

## The restore

Onto a new instance from the newest snapshot, the old one gone or broken. About 30 minutes.

1. **Create the instance from the snapshot, with the restore flag**, and attach nothing yet:

   ```sh
   SNAP=$(aws lightsail get-instance-snapshots --query 'sort_by(instanceSnapshots[?fromInstanceName==`lem-cp`],&createdAt)[-1].name' --output text)
   aws lightsail create-instances-from-snapshot --instance-snapshot-name "$SNAP" \
     --instance-names lem-cp-restored --availability-zone us-west-2a --bundle-id micro_3_0 \
     --key-pair-name lem-owner --ip-address-type ipv4 \
     --user-data "$(cat deploy/host/restore-user-data.yaml)"
   aws lightsail update-instance-metadata-options --instance-name lem-cp-restored \
     --http-tokens required --http-endpoint enabled --http-put-response-hop-limit 1
   aws lightsail put-instance-public-ports --instance-name lem-cp-restored --port-infos \
     '[{"fromPort":22,"toPort":22,"protocol":"tcp","cidrs":["'"$OWNER_IP"'/32"],"cidrListAliases":["lightsail-connect"]}]'
   ```

   The launch script ([`deploy/host/restore-user-data.yaml`](../../deploy/host/restore-user-data.yaml))
   removes the restore gate `/etc/lem/enabled` early in the first boot, before Docker starts. Every
   long-running container bind-mounts that directory without creating it, so Docker cannot start
   nginx or lem-control from the snapshot, and the timers' scripts (`lem-renew`, `lem-selfcheck`,
   `lem-maintenance`) do nothing: lego never runs, so the restored instance cannot race
   production's renewals. Only SSH is open.

   SSH in (`ssh ubuntu@<the instance's temporary address>`), check
   `cat /etc/lem/RESTORE-IN-PROGRESS` and `sudo docker ps` (no Lem container running), and copy the
   secrets in again if any was rotated after the snapshot ([`deploy.md`](deploy.md) "Secrets").

2.-6. **Run the restore**, naming every machine removed or re-keyed since the snapshot:

   ```sh
   sudo /opt/lem/deploy/bin/lem-restore --revoke-machine m_01... --revoke-machine m_01... --yes
   ```

   It runs, with lem-control stopped, through `lem-admin`:
   2. `new-permit-key`: a fresh permit-signing key; the next start withdraws whatever key the
      snapshot held (one withdrawn later as suspect included) and raises every epoch by 1. Then
      `check`: SQLite's `integrity_check`, which must say `ok`;
   3. `revoke-sessions --all`: every session the snapshot held is dead;
   4. `raise-epochs --by 1000`: agents refuse permits below the highest epoch they have seen, and
      the CP raised epochs after the snapshot (one per removal, replacement or withdrawal), so the
      restored CP could otherwise sign below a machine's floor; 1000 is more than any day's raises;
   5. `revoke-machine` for each `--revoke-machine`;
   6. opens the gate and runs `lem-up` (nginx and lem-control start).

3. **Move the static IP** and open the firewall:

   ```sh
   aws lightsail detach-static-ip --static-ip-name lem-cp-ip       # from the old instance, if it still exists
   aws lightsail attach-static-ip --static-ip-name lem-cp-ip --instance-name lem-cp-restored
   aws lightsail put-instance-public-ports --instance-name lem-cp-restored --port-infos '[...]'   # lightsail.md step 4, lem-cp's rules
   aws lightsail enable-add-on --resource-name lem-cp-restored \
     --add-on-request 'addOnType=AutoSnapshot,autoSnapshotAddOnRequest={snapshotTimeOfDay=09:00}'
   ```

   Then `curl https://app.lem.gg/healthz`, sign in, open a terminal on a machine. Every machine
   raises an expected `machine.clone_or_rollback` (ADR-0002 §7.2). Ask every user to re-check their
   machine list. Point the Lightsail `NetworkOut` alarm at the new instance (`put-alarm` with
   `--monitored-resource-name lem-cp-restored`) and delete the old instance once the new one has
   run a day.

**Self-hosted, from `lem-backup`'s tar** on a provisioned host (steps 1-4 of
[`deploy.md`](deploy.md) "Provisioning", secrets copied in, the data directory empty):
`sudo /opt/lem/deploy/bin/lem-restore --from /root/lem-<date>.tar --revoke-machine m_... --yes`.

## The drill (step 10, then quarterly)

1. Steps 1-2 above with the newest snapshot, as `lem-cp-drill`, and **without** moving the static
   IP or touching DNS: the drill never runs lego (the gate keeps it off until `lem-restore`, and
   `lem-restore`'s `lem-up` starts nginx and lem-control only) and never publishes anything.
2. On the drill instance: `sudo /opt/lem/deploy/bin/lem-admin check` (`integrity_check: ok`), and
   `curl -sk --resolve app.lem.gg:443:127.0.0.1 https://app.lem.gg/healthz` (`ok`).
3. Rebuild a throwaway TURN instance (`lem-turn-drill`, [`deploy.md`](deploy.md) "Provisioning",
   the secret copied in by SSH, its certificate from the staging server) and make one allocation
   from the workstation: `turnutils_uclient -u <user> -w <credential> -y turn.lem.gg` with a
   credential the CP mints (the dashboard's connection request, or [`coturn.md`](coturn.md)).
4. Delete both drill instances (`aws lightsail delete-instance`) and check that they are gone
   (`aws lightsail get-instances`). Record the date and the time each step took.

## What the bundle test proves of this

`scripts/bundle-test.sh` takes a snapshot of the running CP's data (lem-control frozen, the
database, its WAL and the key) and a `lem-backup` tar, then signs a session out and removes a
machine, and restores twice (from the snapshot, as hosted; from the tar with `--from`, as
self-hosted). After each, through the production nginx: the session signed out after the snapshot
is refused, alice's account and machine a are back with their ids, machine b (removed after the
snapshot) stays removed, a terminal opens on machine a (its agent has seen higher epochs), carol is
still refused, the active key's id differs from the snapshot's, and `lem-admin check` says `ok`.
With each of steps 2-5 left out of `lem-restore` in turn, the matching check fails. It cannot test
the gate itself (the test runs no systemd and no bind mounts): the drill does.
