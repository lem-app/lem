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
instance. Every line below runs **on the workstation**; `HOST` is the CP's address:

```sh
# once: the age key pair (keep lem.key in the password manager too)
[ -f ~/.age/lem.key ] || { mkdir -p -m 0700 ~/.age && age-keygen -o ~/.age/lem.key && age-keygen -y ~/.age/lem.key > ~/.age/lem.pub; }
d=$(date +%F)
ssh ubuntu@"$HOST" sudo /opt/lem/deploy/bin/lem-backup "/root/lem-$d.tar"
ssh ubuntu@"$HOST" sudo cat "/root/lem-$d.tar" | age -r "$(cat ~/.age/lem.pub)" > "lem-$d.tar.age"
age -d -i ~/.age/lem.key "lem-$d.tar.age" | tar -tf - >/dev/null && echo "the copy decrypts and reads"
ssh ubuntu@"$HOST" sudo shred -u "/root/lem-$d.tar"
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
Pacific, with these lines in it.

**`CP_INSTANCE` is the name of the instance that serves `app.lem.gg` now**: `lem-cp`, and after a
restore the restored instance's name (`lem-cp-restored`). The weekly copy, the restore and the
transfer alarm all use it; after a restore, change it in this calendar entry the same day.

```sh
CP_INSTANCE=lem-cp                                   # the serving CP instance: change it after a restore
export AWS_REGION=us-west-2
# 1. the add-on still runs: the newest automatic snapshot is today's or yesterday's (UTC)
aws lightsail get-auto-snapshots --resource-name "$CP_INSTANCE" --query 'sort_by(autoSnapshots,&date)[-1].[date,status]' --output text
# 2. the copy (once a week), tagged: Lightsail copies no tags
w="lem-cp-weekly-$(date +%F)"
aws lightsail copy-snapshot --source-region us-west-2 --source-resource-name "$CP_INSTANCE" \
  --use-latest-restorable-auto-snapshot --target-snapshot-name "$w"
aws lightsail tag-resource --resource-name "$w" --tags key=project,value=lem key=source,value="$CP_INSTANCE"
# 3. the copies, newest first; delete all but the 4 newest (JMESPath's slice: no GNU-only head -n -4)
aws lightsail get-instance-snapshots --output table \
  --query 'reverse(sort_by(instanceSnapshots[?starts_with(name,`lem-cp-weekly-`)],&createdAt))[].[name,state,createdAt,fromInstanceName]'
for s in $(aws lightsail get-instance-snapshots --output text \
    --query 'reverse(sort_by(instanceSnapshots[?starts_with(name,`lem-cp-weekly-`)],&createdAt))[4:].name'); do
  aws lightsail delete-instance-snapshot --instance-snapshot-name "$s"
done
```

If step 1's date is older than yesterday, the automatic snapshots have stopped: look at the add-on
(`aws lightsail get-instance --instance-name "$CP_INSTANCE" --query 'instance.addOns'`) before
anything else. Each copy costs about $0.05 per GB-month. Rules that keep the backups alive:

- **Never delete `lem-cp`** (or the restored instance that replaces it) before a manual copy of its
  newest automatic snapshot exists and the replacement's own automatic snapshots have started.
- A restored instance does not keep the source's tags (Lightsail does not copy them): the restore
  below passes `project=lem` again.

## The restore gate

A restored disk must not serve until `lem-restore` has run: its old sessions, its permit key
(perhaps one withdrawn later as suspect) and machines removed since would all be live again.
Two barriers keep nginx and lem-control down on a restored instance:

1. **The instance id** (always, with or without anything the operator passes). `provision.sh`
   records the instance's id in `/etc/lem/instance-id`; at every boot `lem-gate.service`, ordered
   before Docker and after both cloud-init stages that can write it (local and network), compares
   it with cloud-init's `/var/lib/cloud/data/instance-id`. An instance created from a snapshot has a new id, so the
   gate `/etc/lem/enabled` is removed before Docker starts. Every long-running container
   bind-mounts the gate without creating it, so Docker cannot start them; `lem-up`, `lem-renew`,
   `lem-selfcheck` and `lem-maintenance` refuse to act; `/etc/lem/RESTORE-IN-PROGRESS` says why.
   `lem-restore` reopens the gate and records the new id.
2. **The restore launch script** ([`deploy/host/restore-user-data.yaml`](../../deploy/host/restore-user-data.yaml)),
   the same in cloud-init's `bootcmd`. Pass it anyway. The console's "create from snapshot"
   offers a launch-script field; whether it pre-fills one is not documented, so the CLI form below is
   the one to use.

**A false closure.** The gate also closes, failing closed, when cloud-init's file is missing or
unreadable on a normal boot of `lem-cp` itself. Then do not run `lem-restore` (it signs everyone out
and replaces the permit key); run, on the instance:

```sh
sudo /opt/lem/deploy/bin/lem-gate-boot --same-instance && sudo /opt/lem/deploy/bin/lem-up
```

It asks the instance metadata service (IMDSv2: the hypervisor's answer, not a file on this disk) for
the instance id, and reopens the gate only if that is exactly the id in `/etc/lem/instance-id`, the
instance the gate was last opened on. It refuses without an answer, without a record, and on any
other id. It cannot skip a real restore: an instance made from a snapshot always has a new id, which
is what the metadata service then names. It changes neither file, so until cloud-init writes the
id again, the next boot closes the gate again (it says so).

The bundle test checks barrier 1: with a changed instance id, a boot leaves nginx and lem-control
down until `lem-restore` (and with the check planted out, they start); with cloud-init's file gone,
the gate closes and `--same-instance` reopens it when the metadata service names the recorded id;
on a new instance it refuses (and with its comparison planted out, it reopens). The real ordering of
`lem-gate.service`, cloud-init and Docker on the Lightsail image is checked by the drill.

## The restore

Onto a new instance from the newest automatic snapshot (or a weekly copy, if `lem-cp` itself is
gone). About 30 minutes.

1. **Create the instance from the snapshot**, with nothing attached yet. `CP_INSTANCE` is the
   instance that served until now (the weekly copy's variable, above); `NEW` the one being made:

   ```sh
   CP_INSTANCE=lem-cp NEW=lem-cp-restored         # after a second restore: CP_INSTANCE=lem-cp-restored NEW=lem-cp-restored-2
   aws lightsail get-auto-snapshots --resource-name "$CP_INSTANCE" --query 'autoSnapshots[].[date,status]' --output table
   aws lightsail create-instances-from-snapshot --source-instance-name "$CP_INSTANCE" --use-latest-restorable-auto-snapshot \
     --instance-names "$NEW" --availability-zone us-west-2a --bundle-id micro_3_0 \
     --key-pair-name lem-owner --ip-address-type ipv4 --tags key=project,value=lem \
     --user-data "$(cat deploy/host/restore-user-data.yaml)"
   #  an older day: --restore-date YYYY-MM-DD instead of --use-latest-restorable-auto-snapshot.
   #  $CP_INSTANCE gone (its automatic snapshots with it): --instance-snapshot-name lem-cp-weekly-<date> instead of both.
   aws lightsail update-instance-metadata-options --instance-name "$NEW" \
     --http-tokens required --http-endpoint enabled --http-put-response-hop-limit 1
   aws lightsail put-instance-public-ports --instance-name "$NEW" --port-infos \
     '[{"fromPort":22,"toPort":22,"protocol":"tcp","cidrs":["'"$OWNER_IP"'/32"],"cidrListAliases":["lightsail-connect"]}]'
   aws lightsail put-alarm --alarm-name "$NEW-network-out" --monitored-resource-name "$NEW" \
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
   4. `raise-epochs --by 1000`: engines refuse permits below the highest epoch they have seen, and
      the CP raised epochs after the snapshot, so the restored CP could otherwise sign below a
      machine's floor; 1000 is more than any day's raises;
   5. `revoke-machine` for each `--revoke-machine`;
   6. reopens the gate (recording this instance's id) and runs `lem-up`.

3. **Move the static IP** and open the firewall: the CP's three rules, exactly those of
   [`lightsail.md`](lightsail.md) step 4 (`put-instance-public-ports` replaces every rule):

   ```sh
   aws lightsail detach-static-ip --static-ip-name lem-cp-ip       # from the old instance, if it still exists
   aws lightsail attach-static-ip --static-ip-name lem-cp-ip --instance-name "$NEW"
   aws lightsail put-instance-public-ports --instance-name "$NEW" --port-infos '[
     {"fromPort":22,"toPort":22,"protocol":"tcp","cidrs":["'"$OWNER_IP"'/32"],"cidrListAliases":["lightsail-connect"]},
     {"fromPort":80,"toPort":80,"protocol":"tcp","cidrs":["0.0.0.0/0"]},
     {"fromPort":443,"toPort":443,"protocol":"tcp","cidrs":["0.0.0.0/0"]}]'
   aws lightsail get-instance-port-states --instance-name "$NEW" --output table   # 22 (your /32), 80, 443: nothing else
   aws lightsail enable-add-on --resource-name "$NEW" \
     --add-on-request 'addOnType=AutoSnapshot,autoSnapshotAddOnRequest={snapshotTimeOfDay=09:00}'
   ```

   The Route 53 key's policy allows `lem-cp-ip` only, and it moved with the instance, so
   `lem-renew` keeps working. Then `curl https://app.lem.gg/healthz`, sign in, open a terminal on a
   machine. Every machine raises an expected `machine.clone_or_rollback` (ADR-0002 §7.2). Ask every
   user to re-check their machine list. **Set `CP_INSTANCE="$NEW"` in the weekly-copy calendar entry
   today.** The old instance: stop it, and delete it (and its `$CP_INSTANCE-network-out` alarm) only
   after a weekly copy of the new one's automatic snapshot exists (above).

**Self-hosted, from `lem-backup`'s tar** on a provisioned host (steps 1-4 of
[`deploy.md`](deploy.md) "Provisioning", secrets copied in, the data directory empty), after
decrypting it (`age -d -i ~/.age/lem.key lem-<date>.tar.age | ssh … 'sudo tee /root/lem.tar >/dev/null'`):
`sudo /opt/lem/deploy/bin/lem-restore --from /root/lem.tar --revoke-machine m_... --yes`.

## Rebuilding the TURN instance

The TURN instance holds no user data, so it is rebuilt, not restored (ADR-0006 §9.1). The new
instance takes a **new name** (Lightsail names are unique, and the old instance should run until
the new one does): the first rebuild, 2026-12-01, replaced `lem-turn` with `lem-turn-2`; a next one
would be `lem-turn-3`. Below, `OLD` and `NEW` are the two names. What keeps its name: the static IP
`lem-turn-ip` (and so `TURN_IP`, the A record `turn.lem.gg`, the `lem-turn-warning` health check's
address and the CP's `LEM_TURN_REPORT_FROM`), the health checks, the compose project `lem-turn`.

1. Create `NEW` and its alarm `NEW-network-out`, firewall and metadata options as in
   [`lightsail.md`](lightsail.md) steps 2-4 (with `NEW` in place of the instance name; step 3's
   static IP stays on `OLD` for now), and provision it as in step 5, over its own temporary public
   address (`NEW_IP` below). When `OLD` still answers, copy its configuration and state host to
   host rather than making them again: `/etc/lem/lem.env`, `/etc/lem/secrets/turn/` (the TURN secret, and with a relay
   allowance `turn-cli-password` and `turn-meter-key`), `/var/lib/lem/lego/` (the ACME accounts and
   the certificate), `/var/lib/lem/selfcheck/` (this month's byte count) and, with a relay allowance,
   `/var/lib/lem/meter/` and `/var/log/lem-coturn/` (the meter's place in coturn's log: without them
   it charges the current log again, [`deploy.md`](deploy.md) "The meter's state"), each with its
   owner and mode kept (`sudo tar -C / -cpf - <paths> | ssh … 'sudo tar -C / -xpf -'`). With a relay
   allowance, also `docker load` the lem-control image on `NEW` and set its `LEM_CONTROL_IMAGE` to
   the id printed there ([`upgrade.md`](upgrade.md)). When `OLD` is gone, make each again:
   [`deploy.md`](deploy.md) "Secrets" (the TURN secret, the same value as the CP's) and "The relay
   allowance" steps 1 and 3.
2. **Before any `lem-renew` or `lem-acme-account`**, put the ACME accounts back, so that CAA's
   `accounturi` still matches (already done if step 1 copied `/var/lib/lem/lego/`):

   ```sh
   age -d -i ~/.age/lem.key "lego-accounts-$TURN_IP.tar.age" |
     ssh ubuntu@"$NEW_IP" 'sudo tar -C /var/lib/lem/lego -xf - && sudo chown -R 64534:64534 /var/lib/lem/lego/accounts'
   ```

   Without that copy, the rebuild has new accounts and Let's Encrypt refuses `turn.lem.gg` until
   CAA names them: run `lem-acme-account` (staging and production), then replace the CAA record set
   at `turn.lem.gg` with the new values (`lem-acme-account --route53-batch`, with `UPSERT` in place
   of `CREATE` for that one name: the record set is Lem's own).
3. Move the address: on `OLD`, `sudo docker compose -p lem-turn --profile meter stop`; then
   `aws lightsail attach-static-ip --static-ip-name lem-turn-ip --instance-name NEW` (it detaches it
   from `OLD`). `NEW`'s SSH host key now answers at `TURN_IP`: replace the old one in
   `known_hosts` (`ssh-keygen -R "$TURN_IP"`, then check the new key's fingerprint against the
   Lightsail console's browser SSH). On `NEW`: `curl -4 -sS https://checkip.amazonaws.com` prints
   `TURN_IP`, then `sudo /opt/lem/deploy/bin/lem-renew` (if the certificate was not copied) and
   `sudo /opt/lem/deploy/bin/lem-up`. Check as in [`deploy.md`](deploy.md) "First start" (the TURN
   part) and, with a relay allowance, "The relay allowance" step 3's checks.
4. **Seed the byte count** if step 1 could not copy `/var/lib/lem/selfcheck/`: the new instance
   starts at zero, but the month's transfer already happened. Lightsail console → `OLD` → Metrics,
   "Network in" plus "Network out" for this month, then `sudo /opt/lem/deploy/bin/lem-selfcheck seed
   <GB>` on `NEW`.
5. `OLD`: stop it at once (a stopped Lightsail instance still bills), and once `NEW` has run a day
   cleanly, delete it and its alarm (`aws lightsail delete-instance --instance-name OLD`,
   `aws lightsail delete-alarm --alarm-name OLD-network-out`). Then change `OLD` to `NEW` everywhere
   the runbooks name the instance ([`lightsail.md`](lightsail.md), this page, [`deploy.md`](deploy.md)).

## The drill (step 10, then quarterly)

1. Steps 1-2 of the restore with the newest automatic snapshot, with `NEW=lem-cp-drill` (the
   instance, its alarm `lem-cp-drill-network-out`), and **without** moving the static IP or
   touching production's DNS. The first creation is **without** `--user-data`, to see barrier 1
   alone on the real image (this is the check of `lem-gate.service`'s ordering after cloud-init):

   ```sh
   CP_INSTANCE=lem-cp NEW=lem-cp-drill
   aws lightsail create-instances-from-snapshot --source-instance-name "$CP_INSTANCE" --use-latest-restorable-auto-snapshot \
     --instance-names "$NEW" --availability-zone us-west-2a --bundle-id micro_3_0 \
     --key-pair-name lem-owner --ip-address-type ipv4 --tags key=project,value=lem
   # then step 1's metadata options, SSH-only firewall and alarm, all with --instance-name "$NEW"
   ```

   SSH in and see `cat /etc/lem/RESTORE-IN-PROGRESS`, `sudo docker ps` with no Lem container, and
   `journalctl -b -u lem-gate.service` saying CLOSED; then, still before `lem-restore`, **stop the
   drill host's timers**, so that the restored production identity does no renewal or maintenance
   there (the Route 53 key would refuse lego anyway, by `aws:SourceIp`):

   ```sh
   sudo systemctl disable --now lem-renew.timer lem-maintenance.timer
   sudo /opt/lem/deploy/bin/lem-restore --yes
   ```
2. On the drill instance: `sudo /opt/lem/deploy/bin/lem-admin check` (`integrity_check: ok`), and
   `curl -sk --resolve app.lem.gg:443:127.0.0.1 https://app.lem.gg/healthz` (`ok`). Then see the
   Route 53 key refused from the drill's address (`aws:SourceIp`), once, by forcing a renewal: a
   plain `lem-renew` asks Route 53 nothing while the certificate is not due.

   ```sh
   sudo /opt/lem/deploy/bin/lem-renew --renew-force    # lego's `run` flag: asks for a certificate now
   #   expected: it fails, and lego's output names AccessDenied for route53:ChangeResourceRecordSets
   ```

   If it succeeds instead, `aws:SourceIp` is not enforced: stop, and fix the policy before anything
   else (the drill then got a certificate for `app.lem.gg`, which is harmless, since CAA allows
   that account, but costs one issuance). Run `lem-renew` nowhere else on the drill: its timers are
   off, and lego must never race production's renewals.
3. A throwaway relay under its own name, `turn-drill.lem.gg` (production's `turn.lem.gg` keeps
   pointing at production, so HTTP-01 for it cannot reach a drill instance): create
   `lem-turn-drill`, `CREATE` an A record `turn-drill.lem.gg` → its address, provision it with
   `LEM_TURN_HOST=turn-drill.lem.gg` and the staging ACME server, `lem-acme-account`, `CREATE` its CAA
   record set (`lem-acme-account --route53-batch`), `lem-renew`, `lem-up`, then one allocation from
   the workstation: `turnutils_uclient -u <user> -w <credential> -y turn-drill.lem.gg` with a
   credential made as [`coturn.md`](coturn.md) shows (the drill's TURN secret).
4. Delete both drill instances (`aws lightsail delete-instance --instance-name lem-cp-drill`, and
   `lem-turn-drill`), their alarms (`aws lightsail delete-alarm --alarm-name lem-cp-drill-network-out`),
   the `turn-drill.lem.gg` A and CAA records (`DELETE`, the same record sets), and check that they are
   gone. Record the date and how long each step took.

## What the bundle test proves of this

`scripts/bundle-test.sh` takes a snapshot of the running CP's data (lem-control frozen, the
database, its WAL and the key) and a `lem-backup` tar, then signs a session out and removes a
machine, and restores twice. The hosted restore goes through the gate: a new instance id, a boot
(the gate check, then the containers' restart), nginx and lem-control seen to stay down, then
`lem-restore`. After each restore, through the production nginx: the session signed out after the
snapshot is refused, alice's account and machine a are back with their ids, machine b (removed after
the snapshot) stays removed, a terminal opens on machine a (its engine has seen higher epochs), carol
is still refused, the active key's id differs from the snapshot's, and `lem-admin check` says `ok`.
With each of steps 2-5 left out of `lem-restore` in turn, and with the gate's check left out of
`lem-gate-boot`, the matching check fails. It cannot test AWS's snapshots, the weekly copy, or the
real boot ordering: the drill does.

## The relay allowance after a restore

With a relay allowance (ADR-0006 Appendix C) the CP's database holds each user's relayed bytes
this month and the meter's last counted report. A restore from a snapshot loses what was counted
after it: the meter's later reports count again from the restored position, so users are
under-charged for that span, never over-charged. Nothing to do; the next month starts at zero.

