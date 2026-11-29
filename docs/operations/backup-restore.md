# Backups, the restore and the drill (ADR-0006 §9.1)

Availability as the owner accepted it (Q7): an RPO of 24 hours and an RTO of about 30 minutes, one
CP instance, no off-host audit record (Q11). Commands assume [`lightsail.md`](lightsail.md) step
0's variables.

## What is copied, where, for how long

| What | How | Where | Kept |
|---|---|---|---|
| The CP instance's whole disk: the database (`/var/lib/lem/control/control.db` and its WAL), the permit-signing key, `/etc/lem` (lem.env, control.json, every secret), lego's accounts and certificates, the bundle, the container logs | Lightsail automatic snapshot, daily at 09:00 UTC ([`lightsail.md`](lightsail.md) step 11) | the AWS account, us-west-2, **tied to the instance**: deleting `lem-cp` deletes every automatic snapshot of it | the 7 newest (Lightsail's rule) |
| The same, weekly | a copy of the newest automatic snapshot to a manual one (below) | the same account, **independent of the instance** | the 4 newest weekly copies |
| The same, before every upgrade | a manual snapshot ([`upgrade.md`](upgrade.md)) | the same | until the upgrade has run a week |
| The TURN instance | nothing but its ACME accounts: it is rebuilt from the bundle | `lego-accounts-<ip>.tar.age` on the owner's workstation ([`lightsail.md`](lightsail.md) step 8) | until the accounts change |
| Self-hosters: the CP's data directory without the permit key | `sudo /opt/lem/deploy/bin/lem-backup /root/lem-<date>.tar`, with lem-control frozen for a second | off the host, encrypted (below) | your choice |

A snapshot is crash-consistent, which SQLite in WAL mode with `synchronous(FULL)` is built to
survive; the drill checks it (`lem-admin check`).

**Every snapshot holds every Lem secret** (the permit key, the Route 53 key, the OIDC and TURN
secrets, the ACME account keys). In the shared AWS account ([`lightsail.md`](lightsail.md), "The
account"), anyone with Lightsail rights there can read them, by creating an instance from a
snapshot, or delete them.

**`lem-backup`'s tar** holds no permit key (a restore makes a fresh one; the key is never copied off
the host, ADR-0006 §6) and no secret, but it does hold every user's email, the allowlist, audit
events with client addresses, session and token hashes and enrollment rows. Off the host, encrypt it
to your own `age` key, which lives on your workstation and in your password manager, never on an
instance:

```sh
sudo /opt/lem/deploy/bin/lem-backup /root/lem-$(date +%F).tar
sudo cat /root/lem-$(date +%F).tar | age -r "$(cat ~/.age/lem.pub)" > lem-$(date +%F).tar.age   # on the workstation
sudo shred -u /root/lem-$(date +%F).tar
```

**What a restore loses.** Everything after the snapshot: sign-ins (everyone signs in again anyway,
step 3), machines enrolled since (they get 4001 and enroll again), and **removals and key
replacements made since**: the restored database still trusts those machines' keys. Nothing records
them off the host (Q11), so the owner re-applies the ones he knows of (step 5) and, after every
restore, asks each alpha user to re-check their machine list.

## The weekly copy (every Sunday, after the maintenance window)

Automatic snapshots die with the instance; a manual copy does not. Copy the newest one every week
and keep the four newest copies. There is no AWS key on the instances (by design), so this runs from
the owner's workstation: a recurring calendar entry, "Lem: weekly snapshot copy", Sundays 10:00
Pacific, with these lines in it:

```sh
aws lightsail copy-snapshot --source-region us-west-2 --source-resource-name lem-cp \
  --use-latest-restorable-auto-snapshot --target-snapshot-name "lem-cp-weekly-$(date +%F)"
aws lightsail get-instance-snapshots \
  --query 'sort_by(instanceSnapshots[?starts_with(name,`lem-cp-weekly-`)],&createdAt)[].[name,state,createdAt]' --output table
# delete all but the 4 newest:
for s in $(aws lightsail get-instance-snapshots --query 'sort_by(instanceSnapshots[?starts_with(name,`lem-cp-weekly-`)],&createdAt)[].name' --output text | tr '\t' '\n' | head -n -4); do
  aws lightsail delete-instance-snapshot --instance-snapshot-name "$s"
done
```

Each copy costs about $0.05 per GB-month. Rules that keep the backups alive:

- **Never delete `lem-cp`** (or the restored instance that replaces it) before a manual copy of its
  newest automatic snapshot exists and the replacement's own automatic snapshots have started.
- A restored instance does not keep the source's tags (Lightsail does not copy them): add
  `project=lem` again (`aws lightsail tag-resource`).

## The restore gate

A restored disk must not serve until `lem-restore` has run: its old sessions, its permit key
(perhaps one withdrawn later as suspect) and machines removed since would all be live again.
Two barriers keep nginx and lem-control down on a restored instance:

1. **The instance id** (always, with or without anything the operator passes). `provision.sh`
   records the instance's id in `/etc/lem/instance-id`; at every boot `lem-gate.service`, ordered
   before Docker, compares it with the id cloud-init's local stage writes
   (`/var/lib/cloud/data/instance-id`). An instance created from a snapshot has a new id, so the
   gate `/etc/lem/enabled` is removed before Docker starts. Every long-running container
   bind-mounts the gate without creating it, so Docker cannot start them; `lem-up`, `lem-renew`,
   `lem-selfcheck` and `lem-maintenance` refuse to act; `/etc/lem/RESTORE-IN-PROGRESS` says why.
   `lem-restore` reopens the gate and records the new id.
2. **The restore launch script** ([`deploy/host/restore-user-data.yaml`](../../deploy/host/restore-user-data.yaml)),
   the same in cloud-init's `bootcmd`. Pass it anyway. The console's "create from snapshot"
   offers a launch-script field; whether it pre-fills one is not documented, so the CLI form below is
   the one to use.

The bundle test checks barrier 1: with a changed instance id, a boot leaves nginx and lem-control
down until `lem-restore` (and with the check planted out, they start). The real ordering of
`lem-gate.service`, cloud-init and Docker on the Lightsail image is checked by the drill.

## The restore

Onto a new instance from the newest automatic snapshot (or a weekly copy, if `lem-cp` itself is
gone). About 30 minutes.

1. **Create the instance from the snapshot**, with nothing attached yet:

   ```sh
   aws lightsail get-auto-snapshots --resource-name lem-cp --query 'autoSnapshots[].[date,status]' --output table
   aws lightsail create-instances-from-snapshot --source-instance-name lem-cp --use-latest-restorable-auto-snapshot \
     --instance-names lem-cp-restored --availability-zone us-west-2a --bundle-id micro_3_0 \
     --key-pair-name lem-owner --ip-address-type ipv4 --tags key=project,value=lem \
     --user-data "$(cat deploy/host/restore-user-data.yaml)"
   #  an older day: --restore-date YYYY-MM-DD instead of --use-latest-restorable-auto-snapshot.
   #  lem-cp gone (its automatic snapshots with it): --instance-snapshot-name lem-cp-weekly-<date> instead of both.
   aws lightsail update-instance-metadata-options --instance-name lem-cp-restored \
     --http-tokens required --http-endpoint enabled --http-put-response-hop-limit 1
   aws lightsail put-instance-public-ports --instance-name lem-cp-restored --port-infos \
     '[{"fromPort":22,"toPort":22,"protocol":"tcp","cidrs":["'"$OWNER_IP"'/32"],"cidrListAliases":["lightsail-connect"]}]'
   aws lightsail put-alarm --alarm-name lem-cp-restored-network-out --monitored-resource-name lem-cp-restored \
     --metric-name NetworkOut --comparison-operator GreaterThanOrEqualToThreshold --threshold 1000000000 \
     --evaluation-periods 3 --datapoints-to-alarm 2 --treat-missing-data notBreaching \
     --contact-protocols Email --notification-triggers ALARM OK --notification-enabled
   ```

   SSH in (`ssh ubuntu@<the instance's temporary address>`), check
   `cat /etc/lem/RESTORE-IN-PROGRESS` and `sudo docker ps` (no Lem container running), and copy the
   secrets in again if any was rotated after the snapshot ([`deploy.md`](deploy.md) "Secrets").

2.-6. **Run the restore**, naming every machine removed or re-keyed since the snapshot:

   ```sh
   sudo /opt/lem/deploy/bin/lem-restore --revoke-machine m_01... --revoke-machine m_01... --yes
   ```

   It runs, with lem-control stopped, through `lem-admin`:
   2. `new-permit-key`: a fresh permit-signing key; the next start withdraws whatever key the
      snapshot held and raises every epoch by 1. Then `check`: SQLite's `integrity_check`, which
      must say `ok`;
   3. `revoke-sessions --all`: every session the snapshot held is dead;
   4. `raise-epochs --by 1000`: agents refuse permits below the highest epoch they have seen, and
      the CP raised epochs after the snapshot, so the restored CP could otherwise sign below a
      machine's floor; 1000 is more than any day's raises;
   5. `revoke-machine` for each `--revoke-machine`;
   6. reopens the gate (recording this instance's id) and runs `lem-up`.

3. **Move the static IP** and open the firewall:

   ```sh
   aws lightsail detach-static-ip --static-ip-name lem-cp-ip       # from the old instance, if it still exists
   aws lightsail attach-static-ip --static-ip-name lem-cp-ip --instance-name lem-cp-restored
   aws lightsail put-instance-public-ports --instance-name lem-cp-restored --port-infos '[...]'   # lightsail.md step 4, lem-cp's rules
   aws lightsail enable-add-on --resource-name lem-cp-restored \
     --add-on-request 'addOnType=AutoSnapshot,autoSnapshotAddOnRequest={snapshotTimeOfDay=09:00}'
   ```

   The Route 53 key's policy allows `lem-cp-ip` only, and it moved with the instance, so
   `lem-renew` keeps working. Then `curl https://app.lem.gg/healthz`, sign in, open a terminal on a
   machine. Every machine raises an expected `machine.clone_or_rollback` (ADR-0002 §7.2). Ask every
   user to re-check their machine list. The old instance: stop it, and delete it only after the
   weekly copy of the new one's automatic snapshot exists (above); its `lem-cp-network-out` alarm
   goes with it.

**Self-hosted, from `lem-backup`'s tar** on a provisioned host (steps 1-4 of
[`deploy.md`](deploy.md) "Provisioning", secrets copied in, the data directory empty), after
decrypting it (`age -d -i ~/.age/lem.key lem-<date>.tar.age | ssh … 'sudo tee /root/lem.tar >/dev/null'`):
`sudo /opt/lem/deploy/bin/lem-restore --from /root/lem.tar --revoke-machine m_... --yes`.

## Rebuilding the TURN instance

1. Create and provision `lem-turn` as in [`lightsail.md`](lightsail.md) steps 2-5 (a new instance,
   attach `lem-turn-ip`), and copy the TURN secret in ([`deploy.md`](deploy.md) "Secrets").
2. **Before any `lem-renew` or `lem-acme-account`**, put the ACME accounts back, so that CAA's
   `accounturi` still matches:

   ```sh
   age -d -i ~/.age/lem.key "lego-accounts-$TURN_IP.tar.age" |
     ssh ubuntu@"$TURN_IP" 'sudo tar -C /var/lib/lem/lego -xf - && sudo chown -R 64534:64534 /var/lib/lem/lego/accounts'
   ```

   Without that copy, the rebuild has new accounts and Let's Encrypt refuses `turn.lem.gg` until
   CAA names them: run `lem-acme-account` (staging and production), then replace the CAA record set
   at `turn.lem.gg` with the new values (`lem-acme-account --route53-batch`, with `UPSERT` in place
   of `CREATE` for that one name: the record set is Lem's own).
3. `sudo /opt/lem/deploy/bin/lem-renew`, then `lem-up`.
4. **Seed the byte count**: Lightsail's count for the month does not reset with the instance.
   Lightsail console → `lem-turn` → Metrics, "Network in" plus "Network out" for this month, then
   `sudo /opt/lem/deploy/bin/lem-selfcheck seed <GB>`.

## The drill (step 10, then quarterly)

1. Steps 1-2 of the restore with the newest automatic snapshot, as `lem-cp-drill`, and **without**
   moving the static IP or touching production's DNS. Check first that the gate closed without the
   launch script: create it once without `--user-data` (barrier 1 alone), SSH in, and see
   `RESTORE-IN-PROGRESS` and no Lem container; then run `lem-restore`.
2. On the drill instance: `sudo /opt/lem/deploy/bin/lem-admin check` (`integrity_check: ok`), and
   `curl -sk --resolve app.lem.gg:443:127.0.0.1 https://app.lem.gg/healthz` (`ok`). Do not run
   `lem-renew` there: the drill instance has another address, so the Route 53 key is refused
   (`aws:SourceIp`), which is itself worth seeing once in lego's log, and lego must never race
   production's renewals anyway.
3. A throwaway relay under its own name, `turn-drill.lem.gg` (production's `turn.lem.gg` keeps
   pointing at production, so HTTP-01 for it cannot reach a drill instance): create
   `lem-turn-drill`, `CREATE` an A record `turn-drill.lem.gg` → its address, provision it with
   `LEM_TURN_HOST=turn-drill.lem.gg` and the staging ACME server, `lem-acme-account`, `CREATE` its CAA
   record set (`lem-acme-account --route53-batch`), `lem-renew`, `lem-up`, then one allocation from
   the workstation: `turnutils_uclient -u <user> -w <credential> -y turn-drill.lem.gg` with a
   credential made as [`coturn.md`](coturn.md) shows (the drill's TURN secret).
4. Delete both drill instances (`aws lightsail delete-instance`), the `turn-drill.lem.gg` A and CAA
   records (`DELETE`, the same record sets), and check that they are gone. Record the date and how
   long each step took.

## What the bundle test proves of this

`scripts/bundle-test.sh` takes a snapshot of the running CP's data (lem-control frozen, the
database, its WAL and the key) and a `lem-backup` tar, then signs a session out and removes a
machine, and restores twice. The hosted restore goes through the gate: a new instance id, a boot
(the gate check, then the containers' restart), nginx and lem-control seen to stay down, then
`lem-restore`. After each restore, through the production nginx: the session signed out after the
snapshot is refused, alice's account and machine a are back with their ids, machine b (removed after
the snapshot) stays removed, a terminal opens on machine a (its agent has seen higher epochs), carol
is still refused, the active key's id differs from the snapshot's, and `lem-admin check` says `ok`.
With each of steps 2-5 left out of `lem-restore` in turn, and with the gate's check left out of
`lem-gate-boot`, the matching check fails. It cannot test AWS's snapshots, the weekly copy, or the
real boot ordering: the drill does.
