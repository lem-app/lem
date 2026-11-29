# The hosted service on AWS Lightsail: every resource, and how to create it

The exact AWS resources of the hosted Lem service (ADR-0006 §3, §4, §9.3; owner decisions of
2026-11-28/29), in the order to create them, with the AWS CLI commands. Nothing here has been run:
this is the plan the owner executes. The bundle that runs on the two instances is `deploy/` (see
[`deploy.md`](deploy.md)); this page is only the AWS side of it.

Conventions: run the commands from a workstation with AWS CLI v2, signed in as the owner's
daily-use identity (MFA, not root). Values you must supply are shell variables set in step 0. Every
command is idempotent or says what to do if it was already run.

## The resources at a glance

| # | Resource | Name | Region | Settings | $/month |
|---|---|---|---|---|---|
| 1 | Budget | `lem-monthly` | global | COST, $30/month; email at 100 % actual and 100 % forecast | 0 |
| 2 | SNS topic + email subscription | `lem-alerts` | us-east-1 | receives the Route 53 health-check alarms | 0 |
| 3 | Lightsail contact method | email | us-west-2 | receives the Lightsail `NetworkOut` alarms | 0 |
| 4 | Lightsail key pair | `lem-owner` | us-west-2 | the owner's SSH public key, imported | 0 |
| 5 | Lightsail instance (CP) | `lem-cp` | us-west-2a | bundle `micro_3_0`: 1 GB RAM, 2 vCPU, 40 GB SSD, 2 TB transfer; blueprint `ubuntu_24_04`; IPv4 only | 7.00 |
| 6 | Lightsail instance (TURN) | `lem-turn` | us-west-2a | bundle `nano_3_0`: 512 MB RAM, 2 vCPU, 20 GB SSD, 1 TB transfer; blueprint `ubuntu_24_04`; IPv4 only | 5.00 |
| 7 | Static IPv4 | `lem-cp-ip` → `lem-cp` | us-west-2 | attached | 0 (attached) |
| 8 | Static IPv4 | `lem-turn-ip` → `lem-turn` | us-west-2 | attached | 0 (attached) |
| 9 | Instance firewall (IPv4) | `lem-cp` | — | TCP 22 from the owner's /32 and `lightsail-connect`; TCP 80, TCP 443 from anywhere | 0 |
| 10 | Instance firewall (IPv4) | `lem-turn` | — | TCP 22 as above; TCP 80, TCP 443, UDP 3478, UDP 49160-49999, TCP 9201 from anywhere | 0 |
| 11 | Instance metadata options | both | — | IMDSv2 required, hop limit 1 (containers cannot reach it) | 0 |
| 12 | Automatic snapshots | `lem-cp` | — | daily at 09:00 UTC, the 7 newest kept (Lightsail's fixed retention) | 1-2 |
| 13 | IAM user | `lem-cp-dns01` | global | no console access; one inline policy; one access key, rotated every 90 days | 0 |
| 14 | IAM inline policy | `lem-cp-dns01-route53` | global | `deploy/aws/route53-acme-policy.json.template`, rendered (below) | 0 |
| 15 | Route 53 records in zone `lem.gg` | see step 9 and 13 | global | A `app`, `*.u`, `turn` (TTL 300); CAA `app`, `u`, `turn` (TTL 300); nothing at the apex | < 0.10 |
| 16 | Route 53 health check | `lem-app-https` | global | HTTPS `app.lem.gg:443/healthz`, SNI, every 30 s, 3 failures | 0.50-0.75 |
| 17 | Route 53 health check | `lem-turn-tls` | global | TCP `turn.lem.gg:443`, every 30 s, 3 failures | 0.50-0.75 |
| 18 | Route 53 health check | `lem-turn-warning` | global | TCP `<TURN static IP>:9201`, every 30 s, 3 failures | 0.50-0.75 |
| 19 | CloudWatch alarms | `lem-app-https`, `lem-turn-tls`, `lem-turn-warning` | us-east-1 | `AWS/Route53 HealthCheckStatus` Minimum < 1 for 2 of 2 minutes → `lem-alerts` | 0.30 |
| 20 | Lightsail metric alarm | `lem-cp-network-out` | us-west-2 | `NetworkOut` ≥ 1 GB per 5 min, 2 of 3 periods → email | 0 |
| 21 | Lightsail metric alarm | `lem-turn-network-out` | us-west-2 | `NetworkOut` ≥ 3 GB per 5 min, 2 of 3 periods → email | 0 |
| — | The 900 GB transfer stop | on `lem-turn` | — | not an AWS resource: the TURN host's self-check (`LEM_BYTE_STOP_GB=900`, `deploy/bin/lem-selfcheck`) | 0 |
| | **Total** | | | plus the zone's own $0.50, which already exists | **≈ 15.50-17.30** |

Not created: a second domain's records (`lemhost.app` stays unused until the browser measurements,
ADR-0006 §5.3), anything at the `lem.gg` apex, MX or SPF, a load balancer, any IPv6 address, an
off-host audit log (Q11), a second region.

Why these numbers: `NetworkOut` is Lightsail's 5-minute sum in bytes. 1 GB per 5 minutes is 3.3 MB/s
sustained, far above the dashboard's own traffic; 3 GB per 5 minutes on the TURN instance is 10
MB/s, half of what one hostile user's 16 allocations can send (20 MB/s, ADR-0006 §3.6). Two of
three periods: an alarm within 10-15 minutes, not on a single burst. The health checks fail after
3 × 30 s, the alarms after 2 more minutes: an outage mails within about 4 minutes.

## 0. Variables

```sh
export AWS_REGION=us-west-2 AWS_DEFAULT_REGION=us-west-2
OWNER_IP=$(curl -4 -s https://checkip.amazonaws.com)     # your IPv4; re-run step 4 when it changes
ALERT_EMAIL=you@example.org                              # where alarms go
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
ZONE_ID=$(aws route53 list-hosted-zones-by-name --dns-name lem.gg --max-items 1 \
  --query 'HostedZones[?Name==`lem.gg.`].Id' --output text | sed 's|/hostedzone/||')
echo "$ACCOUNT_ID $ZONE_ID $OWNER_IP"                    # ZONE_ID must be non-empty (Q1: the zone is in this account)
```

Check the bundles before creating anything (prices and sizes change rarely, but check):

```sh
aws lightsail get-bundles --query "bundles[?bundleId=='micro_3_0' || bundleId=='nano_3_0'].[bundleId,price,ramSizeInGb,diskSizeInGb,transferPerMonthInGb]" --output table
```

Expected: `micro_3_0` 7.0, 1.0, 40, 2048; `nano_3_0` 5.0, 0.5, 20, 1024. If an id differs, pick
the bundle with exactly those figures (IPv4 included, not an `_ipv6_` bundle).

## 1. Cost guards first: the budget, the alert topic, the Lightsail contact

```sh
aws budgets create-budget --account-id "$ACCOUNT_ID" \
  --budget '{"BudgetName":"lem-monthly","BudgetLimit":{"Amount":"30","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
  --notifications-with-subscribers '[
    {"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},
     "Subscribers":[{"SubscriptionType":"EMAIL","Address":"'"$ALERT_EMAIL"'"}]},
    {"Notification":{"NotificationType":"FORECASTED","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},
     "Subscribers":[{"SubscriptionType":"EMAIL","Address":"'"$ALERT_EMAIL"'"}]}]'

TOPIC=$(aws sns create-topic --region us-east-1 --name lem-alerts --query TopicArn --output text)
aws sns subscribe --region us-east-1 --topic-arn "$TOPIC" --protocol email --notification-endpoint "$ALERT_EMAIL"

aws lightsail create-contact-method --protocol Email --contact-endpoint "$ALERT_EMAIL"
```

Confirm both emails (SNS's "AWS Notification - Subscription Confirmation" and Lightsail's
verification) before going on; an unconfirmed subscription delivers nothing.

## 2. The key pair and the two instances

```sh
aws lightsail import-key-pair --key-pair-name lem-owner --public-key-base64 "$(base64 -w0 ~/.ssh/id_ed25519.pub)"
# (if Lightsail refuses the key type, import an RSA 4096 key instead)

for i in cp turn; do
  bundle=micro_3_0; [ "$i" = turn ] && bundle=nano_3_0
  aws lightsail create-instances --instance-names "lem-$i" --availability-zone us-west-2a \
    --blueprint-id ubuntu_24_04 --bundle-id "$bundle" --key-pair-name lem-owner \
    --ip-address-type ipv4 --tags key=project,value=lem
done
aws lightsail get-instances --query 'instances[].[name,state.name,bundleId,ipAddressType]' --output table
```

No launch script (user data): nothing secret may go there (it is readable through the instance
metadata), and provisioning is done over SSH in step 5. A restore uses the restore launch script
([`backup-restore.md`](backup-restore.md)).

## 3. Static IPs, IPv4 only, instance metadata

```sh
for i in cp turn; do
  aws lightsail allocate-static-ip --static-ip-name "lem-$i-ip"
  aws lightsail attach-static-ip --static-ip-name "lem-$i-ip" --instance-name "lem-$i"
  aws lightsail update-instance-metadata-options --instance-name "lem-$i" \
    --http-tokens required --http-endpoint enabled --http-put-response-hop-limit 1
done
CP_IP=$(aws lightsail get-static-ip --static-ip-name lem-cp-ip --query staticIp.ipAddress --output text)
TURN_IP=$(aws lightsail get-static-ip --static-ip-name lem-turn-ip --query staticIp.ipAddress --output text)
echo "CP $CP_IP  TURN $TURN_IP"
```

The instances were created IPv4 only (`--ip-address-type ipv4`), so the IPv6 firewall, whose
default opens SSH to everyone, does not exist. Keep it so: no AAAA records (ADR-0006 §4.1 "IPv4
only at first").

## 4. The instance firewalls

`put-instance-public-ports` replaces every rule of the instance at once (and closes the default
open SSH). `lightsail-connect` keeps the browser SSH of the Lightsail console working: the way back
in when `OWNER_IP` changes.

```sh
aws lightsail put-instance-public-ports --instance-name lem-cp --port-infos '[
  {"fromPort":22,"toPort":22,"protocol":"tcp","cidrs":["'"$OWNER_IP"'/32"],"cidrListAliases":["lightsail-connect"]},
  {"fromPort":80,"toPort":80,"protocol":"tcp","cidrs":["0.0.0.0/0"]},
  {"fromPort":443,"toPort":443,"protocol":"tcp","cidrs":["0.0.0.0/0"]}]'

aws lightsail put-instance-public-ports --instance-name lem-turn --port-infos '[
  {"fromPort":22,"toPort":22,"protocol":"tcp","cidrs":["'"$OWNER_IP"'/32"],"cidrListAliases":["lightsail-connect"]},
  {"fromPort":80,"toPort":80,"protocol":"tcp","cidrs":["0.0.0.0/0"]},
  {"fromPort":443,"toPort":443,"protocol":"tcp","cidrs":["0.0.0.0/0"]},
  {"fromPort":3478,"toPort":3478,"protocol":"udp","cidrs":["0.0.0.0/0"]},
  {"fromPort":49160,"toPort":49999,"protocol":"udp","cidrs":["0.0.0.0/0"]},
  {"fromPort":9201,"toPort":9201,"protocol":"tcp","cidrs":["0.0.0.0/0"]}]'

for i in cp turn; do aws lightsail get-instance-port-states --instance-name "lem-$i" --output table; done
```

What each port is: CP 80 redirects `app.lem.gg` to HTTPS and answers nothing else; CP 443 is nginx
(dashboard, API, the label hosts). TURN 80 is lego's HTTP-01 listener, only while `lem-renew`
runs (otherwise closed at the host); TURN 443 is `turns:`; UDP 3478 is STUN and `turn:`; UDP
49160-49999 is coturn's relay range (840 ports, `min-port`/`max-port`); TCP 9201 is the warning
listener the `lem-turn-warning` health check connects to (it answers 204 and nothing else). The
Lightsail firewall does not filter the private network between the two instances, nor anything
outbound: the hosts' own nftables table does the former (`deploy/host/nftables.nft.template`).

## 5. Provision both instances (on each, over SSH)

Follow [`deploy.md`](deploy.md) "Provisioning" for each instance: copy the bundle to `/opt/lem`,
write `/etc/lem/lem.env`, run `sudo /opt/lem/deploy/host/provision.sh`. Come back here for step 6
when the CP instance's `lem.env` holds `LEM_AWS_HOSTED_ZONE_ID=$ZONE_ID`.

## 6. The IAM user and its scoped Route 53 policy (CP instance only)

The CP's lego writes TXT records at the two `_acme-challenge` names and nothing else (ADR-0006
§4.2). Render the policy on the CP instance (it fills in the zone id and the two names from
`lem.env`) and bring it back:

```sh
ssh ubuntu@"$CP_IP" sudo /opt/lem/deploy/bin/lem-render iam-policy > route53-acme-policy.json
cat route53-acme-policy.json   # Allow ChangeResourceRecordSets on hostedzone/$ZONE_ID only when every
                               # name is _acme-challenge.app.lem.gg or _acme-challenge.u.lem.gg, every
                               # type TXT, every action UPSERT or DELETE; ListResourceRecordSets on the
                               # zone; GetChange and ListHostedZonesByName
aws iam create-user --user-name lem-cp-dns01 --tags Key=project,Value=lem
aws iam put-user-policy --user-name lem-cp-dns01 --policy-name lem-cp-dns01-route53 \
  --policy-document file://route53-acme-policy.json
aws iam create-access-key --user-name lem-cp-dns01 \
  --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text |
  { read -r id secret; printf '[default]\naws_access_key_id = %s\naws_secret_access_key = %s\n' "$id" "$secret"; } |
  ssh ubuntu@"$CP_IP" 'sudo install -m 0600 -o 101 -g 101 /dev/stdin /etc/lem/secrets/lego/aws-credentials'
```

The key never touches the workstation's disk or shell history. The bundle test runs lego against a
fake Route 53 that enforces this same rendered policy (lego's calls all allowed; an A record, a TXT
at another name and a CREATE refused), so a policy that lego cannot work with fails there first.

Rotation, every 90 days: `aws iam create-access-key` again into the same file (as above), run
`sudo /opt/lem/deploy/bin/lem-renew` once to see it work, then
`aws iam delete-access-key --user-name lem-cp-dns01 --access-key-id <the old id>`
(`aws iam list-access-keys --user-name lem-cp-dns01` shows both).

## 7. The TURN name (before the TURN certificate)

HTTP-01 needs `turn.lem.gg` to point at the TURN instance; this record does not expose the
dashboard, so it can go first.

```sh
aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch '{"Changes":[
  {"Action":"UPSERT","ResourceRecordSet":{"Name":"turn.lem.gg.","Type":"A","TTL":300,"ResourceRecords":[{"Value":"'"$TURN_IP"'"}]}}]}'
```

## 8. ACME accounts, then CAA, then certificates

On each instance, with `LEM_ACME_SERVER` at the **staging** URL (lem.env's default), register the
account and note its URI; then switch `/etc/lem/lem.env` to the production URL and do it again:

```sh
sudo /opt/lem/deploy/bin/lem-acme-account     # prints the account and its URI
```

That gives four URIs: `CP_STAGING_URI`, `CP_PROD_URI` (CP instance), `TURN_STAGING_URI`,
`TURN_PROD_URI` (TURN instance). Publish the CAA records that pin them, before any certificate is
asked for (CAA values are additive; nothing at the apex is touched):

```sh
caa() { printf '{"Value":"0 %s \\"letsencrypt.org;validationmethods=%s;accounturi=%s\\""}' "$1" "$2" "$3"; }
aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch '{"Changes":[
  {"Action":"UPSERT","ResourceRecordSet":{"Name":"app.lem.gg.","Type":"CAA","TTL":300,"ResourceRecords":[
    '"$(caa issue dns-01 "$CP_PROD_URI")"','"$(caa issue dns-01 "$CP_STAGING_URI")"']}},
  {"Action":"UPSERT","ResourceRecordSet":{"Name":"u.lem.gg.","Type":"CAA","TTL":300,"ResourceRecords":[
    '"$(caa issue dns-01 "$CP_PROD_URI")"','"$(caa issue dns-01 "$CP_STAGING_URI")"',
    '"$(caa issuewild dns-01 "$CP_PROD_URI")"','"$(caa issuewild dns-01 "$CP_STAGING_URI")"']}},
  {"Action":"UPSERT","ResourceRecordSet":{"Name":"turn.lem.gg.","Type":"CAA","TTL":300,"ResourceRecords":[
    '"$(caa issue http-01 "$TURN_PROD_URI")"','"$(caa issue http-01 "$TURN_STAGING_URI")"']}}]}'
dig +short CAA app.lem.gg CAA u.lem.gg CAA turn.lem.gg
```

Then certificates, staging first: set `LEM_ACME_SERVER` back to staging on both instances and run
`sudo /opt/lem/deploy/bin/lem-renew`; when both succeed, set production and run
`sudo /opt/lem/deploy/bin/lem-renew --renew-force` (forced once: the staging certificate is not
due for renewal, but it must be replaced). From then on the timers renew.

## 9. Start, check before DNS, then publish

Start both stacks and run every pre-DNS check of [`deploy.md`](deploy.md) "First start" (the
owner's `allow`, a refused stranger with no row written, the terminator checks over
`curl --resolve`, `ss -ulpn` on the TURN host). Only then publish the dashboard's names:

```sh
aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch '{"Changes":[
  {"Action":"UPSERT","ResourceRecordSet":{"Name":"app.lem.gg.","Type":"A","TTL":300,"ResourceRecords":[{"Value":"'"$CP_IP"'"}]}},
  {"Action":"UPSERT","ResourceRecordSet":{"Name":"\\052.u.lem.gg.","Type":"A","TTL":300,"ResourceRecords":[{"Value":"'"$CP_IP"'"}]}}]}'
dig +short app.lem.gg x1.u.lem.gg turn.lem.gg
```

(`\052` is Route 53's escape for `*`; the CLI also accepts a literal `*.u.lem.gg.`.)

## 10. Health checks and their alarms

```sh
hc() { # name config-json
  local id
  id=$(aws route53 create-health-check --caller-reference "$1-$(date +%s)" --health-check-config "$2" \
    --query HealthCheck.Id --output text)
  aws route53 change-tags-for-resource --resource-type healthcheck --resource-id "$id" --add-tags Key=Name,Value="$1"
  aws cloudwatch put-metric-alarm --region us-east-1 --alarm-name "$1" \
    --namespace AWS/Route53 --metric-name HealthCheckStatus --dimensions Name=HealthCheckId,Value="$id" \
    --statistic Minimum --period 60 --evaluation-periods 2 --datapoints-to-alarm 2 --threshold 1 \
    --comparison-operator LessThanThreshold --treat-missing-data breaching \
    --alarm-actions "$TOPIC" --ok-actions "$TOPIC"
  echo "$1 $id"
}
hc lem-app-https '{"Type":"HTTPS","FullyQualifiedDomainName":"app.lem.gg","Port":443,"ResourcePath":"/healthz","RequestInterval":30,"FailureThreshold":3,"EnableSNI":true}'
hc lem-turn-tls '{"Type":"TCP","FullyQualifiedDomainName":"turn.lem.gg","Port":443,"RequestInterval":30,"FailureThreshold":3}'
hc lem-turn-warning '{"Type":"TCP","IPAddress":"'"$TURN_IP"'","Port":9201,"RequestInterval":30,"FailureThreshold":3}'
```

Run `hc` once per check: a second run makes a second check (`aws route53 list-health-checks`, and
`delete-health-check` the extra). Route 53 does not validate certificates (ADR-0006 §9.3), so
certificate expiry is the self-check's: within 14 days it turns `lem-app-https` (503) or
`lem-turn-warning` (closed) red.

## 11. Transfer alarms and snapshots

```sh
alarm() { # instance threshold-bytes
  aws lightsail put-alarm --alarm-name "$1-network-out" --monitored-resource-name "$1" \
    --metric-name NetworkOut --comparison-operator GreaterThanOrEqualToThreshold --threshold "$2" \
    --evaluation-periods 3 --datapoints-to-alarm 2 --treat-missing-data notBreaching \
    --contact-protocols Email --notification-triggers ALARM OK --notification-enabled
}
alarm lem-cp 1000000000
alarm lem-turn 3000000000

aws lightsail enable-add-on --resource-name lem-cp \
  --add-on-request 'addOnType=AutoSnapshot,autoSnapshotAddOnRequest={snapshotTimeOfDay=09:00}'
aws lightsail get-auto-snapshots --resource-name lem-cp
```

09:00 UTC is 01:00 or 02:00 in Oregon, before the Sunday 03:00 maintenance window, so a weekly reboot
never coincides with the snapshot. The TURN instance has no snapshots: it is rebuilt (ADR-0006
§9.1).

## 12. Check that everything exists

```sh
aws budgets describe-budget --account-id "$ACCOUNT_ID" --budget-name lem-monthly --query 'Budget.BudgetLimit'
aws lightsail get-instances --query 'instances[].[name,bundleId,publicIpAddress,ipAddressType,metadataOptions.httpTokens]' --output table
aws lightsail get-static-ips --query 'staticIps[].[name,ipAddress,attachedTo]' --output table
aws lightsail get-alarms --query 'alarms[].[name,metricName,threshold,state]' --output table
aws iam list-user-policies --user-name lem-cp-dns01
aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" \
  --query "ResourceRecordSets[?contains(Name,'app.lem.gg') || contains(Name,'u.lem.gg') || contains(Name,'turn.lem.gg')].[Name,Type,TTL]" --output table
aws route53 list-health-checks --query 'HealthChecks[].[Id,HealthCheckConfig.Type,HealthCheckConfig.FullyQualifiedDomainName,HealthCheckConfig.IPAddress,HealthCheckConfig.Port]' --output table
aws cloudwatch describe-alarms --region us-east-1 --alarm-name-prefix lem- --query 'MetricAlarms[].[AlarmName,StateValue]' --output table
```

## Removing it all

In this order: CloudWatch alarms (`delete-alarms --region us-east-1`), health checks
(`delete-health-check`), the A and CAA records (`DELETE` with the same record sets), the Lightsail
alarms (`delete-alarm`), the auto-snapshot add-on (`disable-add-on`) and snapshots, static IPs
(`detach-static-ip`, `release-static-ip`), instances (`delete-instance`), the IAM key, policy and
user, the SNS topic, the budget.
