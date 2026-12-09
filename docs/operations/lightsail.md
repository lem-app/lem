# The hosted service on AWS Lightsail: every resource, and how to create it

The exact AWS resources of the hosted Lem service (ADR-0006 §3, §4, §9.3; owner decisions of
2026-11-28/29), in the order to create them, with the AWS CLI commands. Nothing here has been run:
this is the plan the owner executes. The bundle that runs on the two instances is `deploy/` (see
[`deploy.md`](deploy.md)); this page is only the AWS side of it.

Conventions: run the commands from a workstation with AWS CLI v2, signed in as the owner's
daily-use identity (MFA, not root). Values you must supply are shell variables set in step 0.
Each command is marked **re-runnable** (safe to run again) or **once** (a second run fails or makes
a duplicate; check with the `get`/`list` command given before running it again).

## The account: shared, for now (owner decision, 2026-11-29)

Lem lives in the owner's existing AWS account, beside unrelated resources that must never be
touched. Everything here is named `lem-*` and tagged `project=lem` where the service takes tags,
and nothing here lists, changes or deletes anything else. What sharing the account means, plainly:

- **Cost.** Three signals, of which two are guards (review deploy-bundle-2 M2):
  - **the guard: a Lightsail budget** (`lem-lightsail`, step 1), filtered by *service*, not by tag.
    It sees every Lightsail charge, the transfer overage included, whatever the tags say, and so
    also the account's other Lightsail use. **Owner decision, 2026-11-29:** the account's other
    project runs one Lightsail instance in us-west-2, so `lem-lightsail` is $45 and counts both
    (Lem's $14 of instances, $12 before the TURN instance moved to `micro_3_0` on 2026-12-01,
    plus that one and some overage); the tag budget stays $30. Step 1's check still runs, and anything beyond that one known instance stops it;
  - **the guard: Cost Anomaly Detection** on the account's AWS-services monitor, mailing a daily
    summary (free). It catches spend that escapes both budgets, after its 10 days of history, up to
    24 hours after the usage. It does not analyse Route 53;
  - **a report: the tag budget** (`lem-monthly`, step 2b), filtered to the cost-allocation tag
    `project=lem`. It shows Lem's share, but it starts only once the tag is active (up to 24 hours
    after tagged resources exist), and it does not see automatic or manual snapshots (Lightsail
    copies no tags to them), the `lem.gg` zone and its queries (shared with the homepage), or,
    possibly, the transfer overage: whether overage line items carry the instance's tags is
    **unverified**.

  What escapes all three: Route 53 (the zone, queries, health checks: under $4 a month, step 10),
  and anything costing less than the anomaly threshold.
- **Alarm contacts.** Lightsail allows one email contact per region, and every Lightsail alarm in
  us-west-2 notifies it: other projects' Lightsail alarms go to the same address, and if one exists
  already, Lem's alarms go to *that* address (step 1 checks).
- **Secrets.** Every Lem snapshot (automatic or manual) holds every Lem secret: the permit key, the
  Route 53 key, the OIDC client secrets, the TURN secret, the ACME account keys. Anyone with
  Lightsail rights in this account can create an instance from a snapshot and read them all, or
  delete the snapshots (and deleting `lem-cp` deletes its automatic snapshots too). The account's
  other principals are therefore inside Lem's trust boundary.
- **Recommended now that sign-up is open (the public alpha):** move Lem to its own member account
  (AWS Organizations, consolidated billing keeps one bill). The budget, contact methods, IAM and
  snapshots then mean Lem and nothing else.

## The resources at a glance

| # | Resource | Name | Region | Settings | $/month |
|---|---|---|---|---|---|
| 1 | Budget (guard) | `lem-lightsail` | global | COST, $45/month, filtered to the service Amazon Lightsail (Lem's and the other project's one us-west-2 instance, owner decision 2026-11-29); email at 100 % actual and 100 % forecast | 0 |
| 1a | Cost Anomaly Detection subscription (guard) | `lem-anomalies` | global | on the account's AWS-services monitor (created if there is none); daily email, anomalies ≥ $10 | 0 |
| 1b | Budget (report) | `lem-monthly` | global | COST, $30/month, filtered to tag `project=lem`; made after the tag is active (step 2b) | 0 |
| 2 | SNS topic + email subscription | `lem-alerts` | us-east-1 | receives the Route 53 health-check alarms; tagged | 0 |
| 3 | Lightsail contact method | email | us-west-2 | one per region, shared with any other Lightsail use there | 0 |
| 4 | Lightsail key pair | `lem-owner` | us-west-2 | the owner's RSA public key, imported; tagged | 0 |
| 5 | Lightsail instance (CP) | `lem-cp` | us-west-2a | bundle `micro_3_0`: 1 GB RAM, 2 vCPU, 40 GB SSD, 2 TB transfer; blueprint `ubuntu_24_04`; IPv4 only; tagged | 7.00 |
| 6 | Lightsail instance (TURN) | `lem-turn-2` | us-west-2a | bundle `micro_3_0`: 1 GB RAM, 2 vCPU, 40 GB SSD, 2 TB transfer; IPv4 only; tagged (see below: why not `nano_3_0`, and why the `-2`) | 7.00 |
| 7 | Static IPv4 | `lem-cp-ip` → `lem-cp` | us-west-2 | attached (static IPs take no tags) | 0 (attached) |
| 8 | Static IPv4 | `lem-turn-ip` → `lem-turn-2` | us-west-2 | attached | 0 (attached) |
| 9 | Lightsail metric alarm | `lem-cp-network-out` | us-west-2 | `NetworkOut` ≥ 1 GB per 5 min, 2 of 3 periods → email | 0 |
| 10 | Lightsail metric alarm | `lem-turn-2-network-out` | us-west-2 | `NetworkOut` ≥ 3 GB per 5 min, 2 of 3 periods → email | 0 |
| 11 | Instance firewall (IPv4) | `lem-cp` | — | TCP 22 from the owner's /32 and `lightsail-connect`; TCP 80, TCP 443 from anywhere | 0 |
| 12 | Instance firewall (IPv4) | `lem-turn-2` | — | TCP 22 as above; TCP 80, TCP 443, UDP 3478, UDP 49160-49999, TCP 9201 from anywhere | 0 |
| 13 | Instance metadata options | both | — | IMDSv2 required, hop limit 1 (containers cannot reach it) | 0 |
| 14 | Automatic snapshots | `lem-cp` | — | daily at 09:00 UTC, the 7 newest kept (Lightsail's rule); deleted with the instance | 1-2 |
| 15 | Weekly manual snapshot | `lem-cp-weekly-<date>` | us-west-2 | a copy of the newest automatic snapshot every Sunday, the 4 newest kept ([`backup-restore.md`](backup-restore.md)) | 0.50-1 |
| 16 | IAM user | `lem-cp-dns01` | global | no console access; one inline policy; one access key, rotated every 90 days; tagged | 0 |
| 17 | IAM inline policy | `lem-cp-dns01-route53` | global | `deploy/aws/route53-acme-policy.json.template`, rendered (step 6): TXT at the two `_acme-challenge` names only, UPSERT/DELETE only, only from `lem-cp-ip` | 0 |
| 18 | Route 53 records in zone `lem.gg` | see steps 7-9 | global | A `app`, `*.u`, `turn` (TTL 300); CAA `app`, `u`, `turn` (TTL 300); created, never replacing anything | < 0.10 |
| 19 | Route 53 health check | `lem-app-https` | global | HTTPS `app.lem.gg:443/healthz`, SNI, every 30 s, 3 failures; tagged | 1.50-2.75 |
| 20 | Route 53 health check | `lem-turn-tls` | global | TCP `turn.lem.gg:443`, every 30 s, 3 failures; tagged | 0.50-0.75 |
| 21 | Route 53 health check | `lem-turn-warning` | global | TCP `<TURN static IP>:9201`, every 30 s, 3 failures; tagged | 0.50-0.75 |
| 22 | CloudWatch alarms | `lem-app-https`, `lem-turn-tls`, `lem-turn-warning` | us-east-1 | `AWS/Route53 HealthCheckStatus` Minimum < 1 for 2 of 2 minutes → `lem-alerts`; tagged | 0.30 |
| — | The 1800 GB transfer stop | on `lem-turn-2` | — | not an AWS resource: the TURN host's self-check (`LEM_BYTE_STOP_GB=1800` in its `lem.env`: `micro_3_0` includes 2 TB a month; `lem.env.example`'s 900 is for a 1 TB instance; `deploy/bin/lem-selfcheck`) | 0 |
| | **Total** | | | plus the zone's own $0.50, which already exists | **≈ 18.50-21.30** |

**The TURN instance is `lem-turn-2`, a `micro_3_0`** (owner decision, 2026-12-01). The first TURN
instance, `lem-turn` on `nano_3_0` (512 MB, of which 412 MB usable, no swap), ran out of memory
during apt jobs (alarms 2026-11-30 and 2026-12-01), so it was rebuilt on the 1 GB bundle as
[`backup-restore.md`](backup-restore.md) "Rebuilding the TURN instance" does it: a new instance
under a new name, `lem-turn-ip` moved to it, the old one and its `lem-turn-network-out` alarm
deleted. The `-2` is only that new name; the static IP, the DNS name `turn.lem.gg`, the compose
project `lem-turn` and its containers (`lem-turn-coturn-1`, ...) and the health checks
`lem-turn-tls` and `lem-turn-warning` kept theirs. It costs $2 more than ADR-0006 §3's $5 plan
(the "$7 plan if 512 MB is short" that row foresaw), and its 2 TB of transfer doubles the byte
stop to 1800 GB. A fresh deployment can create it as `lem-turn-2` directly (step 2), or as any
other name, if every command below that names it is changed with it.

HTTPS is a Route 53 "optional feature" (+$1.00 for an AWS endpoint, +$2.00 otherwise, on the
$0.50/$0.75 base: https://aws.amazon.com/route53/pricing/). Whether a Lightsail static IP counts as
an AWS endpoint is not settled by that page, hence the ranges.

Not created: a second domain's records (the frames' own domain comes later, by
[`frame-domain.md`](frame-domain.md); the hosted service's frames are on `lemhosted.app` since
2026-12-09, and `lemhost.app`, their domain from 2026-12-07, is retired and kept registered),
anything at the `lem.gg` apex, MX or SPF, a load balancer, any IPv6 address, an off-host audit log
(Q11), a second region.

Why these numbers: `NetworkOut` is Lightsail's 5-minute sum in bytes. 1 GB per 5 minutes is 3.3 MB/s
sustained, far above the dashboard's own traffic; 3 GB per 5 minutes on the TURN instance is 10
MB/s, half of what one hostile user's 16 allocations can send (20 MB/s, ADR-0006 §3.6). Two of
three periods: an alarm within 10-15 minutes, not on a single burst. The health checks fail after
3 × 30 s, the alarms after 2 more minutes: an outage mails within about 4 minutes.

## 0. Variables, and what is already in `lem.gg` (re-runnable)

```sh
export AWS_REGION=us-west-2 AWS_DEFAULT_REGION=us-west-2
OWNER_IP=$(curl -4 -s https://checkip.amazonaws.com)     # your IPv4; re-run step 4 when it changes
ALERT_EMAIL=you@example.org                              # where alarms go
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
ZONE_ID=$(aws route53 list-hosted-zones-by-name --dns-name lem.gg \
  --query 'HostedZones[?Name==`lem.gg.` && Config.PrivateZone==`false`].Id' --output text | sed 's|/hostedzone/||')
echo "$ACCOUNT_ID $ZONE_ID $OWNER_IP"                    # exactly one ZONE_ID: the public zone
```

Save the whole zone as it is now, and stop if any name Lem uses exists already. `ZONE_BEFORE` is
the one file step 12 compares against: set it once, and keep it with these notes.

```sh
ZONE_BEFORE=lem.gg-before-$(date +%F).json                # once; set it to that same name in a later session
[ -e "$ZONE_BEFORE" ] || aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" > "$ZONE_BEFORE"
aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" --query "ResourceRecordSets[?
  Name=='app.lem.gg.' || Name=='u.lem.gg.' || Name=='\\052.u.lem.gg.' || Name=='turn.lem.gg.' ||
  Name=='turn-drill.lem.gg.' || starts_with(Name,'_acme-challenge.') || Name=='\\052.lem.gg.'].[Name,Type]" --output text
#   must print nothing. If it prints anything: STOP, and decide with whoever owns that record.
aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" --query "ResourceRecordSets[?Name=='lem.gg.' && Type=='CAA']"
#   write down what it prints: an apex CAA does not limit names that carry their own, but know it.
```

Every Lem record below is made with `CREATE`, which fails if the record set exists, so nothing of
anyone else's can be replaced. One consequence to know: if a wildcard `*.lem.gg` exists (it must
not, by the check above), a CAA at `u.lem.gg` would make `u.lem.gg` an existing name and the
wildcard would stop answering for `x.u.lem.gg`.

Check the bundles (prices and sizes change rarely, but check):

```sh
aws lightsail get-bundles --query "bundles[?bundleId=='micro_3_0' || bundleId=='nano_3_0'].[bundleId,price,ramSizeInGb,diskSizeInGb,transferPerMonthInGb]" --output table
```

Expected: `micro_3_0` 7.0, 1.0, 40, 2048 (both instances); `nano_3_0` 5.0, 0.5, 20, 1024 (the first
TURN instance's, too small: see above). If an id differs, pick
the bundle with exactly those figures (IPv4 included, not an `_ipv6_` bundle).

## 1. Cost guards and contacts

**First, check what else in the account uses Lightsail** (re-runnable, read-only). The
Lightsail budget below counts every Lightsail charge, so it must be known what else it counts, in any
region:

```sh
for r in $(aws lightsail get-regions --query 'regions[].name' --output text); do
  printf '%s instances: ' "$r"; aws lightsail get-instances --region "$r" --query 'length(instances)' --output text
done
# expected: us-west-2 says 1 (the other project's instance, the known case below; 1 more for each
# lem-* instance once step 2 ran), every other region 0. Any other Lightsail spend in the last three
# months (databases, buckets, containers, distributions): only that instance's cost.
aws lightsail get-instances --region us-west-2 --query 'instances[?!starts_with(name,`lem-`)].[name,bundleId,tags]' --output table
#   exactly the one known instance of the other project
aws ce get-cost-and-usage --granularity MONTHLY --metrics UnblendedCost \
  --time-period Start="$(date -u -d '-3 month' +%Y-%m-01)",End="$(date -u +%Y-%m-%d)" \
  --filter '{"Dimensions":{"Key":"SERVICE","Values":["Amazon Lightsail"]}}' \
  --query 'ResultsByTime[].[TimePeriod.Start,Total.UnblendedCost.Amount]' --output text
aws ce get-dimension-values --dimension SERVICE --search-string Lightsail \
  --time-period Start="$(date -u -d '-3 month' +%Y-%m-01)",End="$(date -u +%Y-%m-%d)" --query 'DimensionValues[].Value'
#   the service's exact name, if the account has ever used it: "Amazon Lightsail" is what the filters use
```

**The known case** (owner decision, 2026-11-29): the account's other project runs one Lightsail
instance in us-west-2. The budget below therefore counts it too and is set to $45: Lem's two
instances ($14), that instance, and room for overage. **Anything else** (another instance, another
region, a database, a bucket, spend the known instance does not explain): stop and report it to the
owner. Do not guess whose it is or create the budget; the owner decides. On a macOS workstation,
`date -d` is GNU's: use `gdate` or type the two dates.

The Lightsail budget, the guard (**once**: check with `aws budgets describe-budgets --account-id "$ACCOUNT_ID"`):

```sh
notify='[
  {"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},
   "Subscribers":[{"SubscriptionType":"EMAIL","Address":"'"$ALERT_EMAIL"'"}]},
  {"Notification":{"NotificationType":"FORECASTED","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},
   "Subscribers":[{"SubscriptionType":"EMAIL","Address":"'"$ALERT_EMAIL"'"}]}]'
aws budgets create-budget --account-id "$ACCOUNT_ID" \
  --budget '{"BudgetName":"lem-lightsail","BudgetLimit":{"Amount":"45","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST",
             "CostFilters":{"Service":["Amazon Lightsail"]}}' \
  --notifications-with-subscribers "$notify"
```

Cost Anomaly Detection, the account-wide signal (free; the Cost Explorer API calls cost $0.01 each).
An account holds one AWS-services monitor, and new accounts get one by default: use it if it
exists, create it only if none does, and never change an existing monitor or subscription. Write
down which case happened, for the removal at the end:

```sh
# find (re-runnable): the AWS-services monitor's ARN, or "None"
MON=$(aws ce get-anomaly-monitors \
  --query "AnomalyMonitors[?MonitorType=='DIMENSIONAL' && MonitorDimension=='SERVICE'].MonitorArn | [0]" --output text)
if [ "$MON" = None ] || [ -z "$MON" ]; then
  # or create (once): only when the account has none
  MON=$(aws ce create-anomaly-monitor \
    --anomaly-monitor '{"MonitorName":"lem-aws-services","MonitorType":"DIMENSIONAL","MonitorDimension":"SERVICE"}' \
    --query MonitorArn --output text)
  echo "monitor CREATED by Lem: $MON   <- note it: the removal deletes it"
else
  echo "monitor EXISTED: $MON   <- note it: the removal leaves it alone"
fi
# Lem's own subscription on it: a new subscription, which changes neither the monitor nor any
# other subscription. Once: skip it if this prints a line already.
aws ce get-anomaly-subscriptions --query 'AnomalySubscriptions[?SubscriptionName==`lem-anomalies`].SubscriptionArn' --output text
aws ce create-anomaly-subscription --anomaly-subscription '{"SubscriptionName":"lem-anomalies",
  "MonitorArnList":["'"$MON"'"],"Subscribers":[{"Type":"EMAIL","Address":"'"$ALERT_EMAIL"'"}],"Frequency":"DAILY",
  "ThresholdExpression":{"Dimensions":{"Key":"ANOMALY_TOTAL_IMPACT_ABSOLUTE","Values":["10"],"MatchOptions":["GREATER_THAN_OR_EQUAL"]}}}'
```

No `update-anomaly-*` call appears anywhere in this page. The monitor needs about 10 days of
history before it reports, reports up to 24 hours after the usage, and leaves out Route 53. A
shared monitor is the account's: Lem's subscription only adds Lem's address to it, and the removal
at the end deletes the subscription, and the monitor only if this step created it.

The alert topic (`create-topic` is re-runnable; `subscribe` sends a new confirmation each time):

```sh
TOPIC=$(aws sns create-topic --region us-east-1 --name lem-alerts --tags Key=project,Value=lem --query TopicArn --output text)
aws sns subscribe --region us-east-1 --topic-arn "$TOPIC" --protocol email --notification-endpoint "$ALERT_EMAIL"
```

The Lightsail contact: one email per region, shared. Look first:

```sh
aws lightsail get-contact-methods --query 'contactMethods[].[protocol,contactEndpoint,status]' --output table
# none: create it (once), and note "contact CREATED by Lem" for the removal at the end
aws lightsail create-contact-method --protocol Email --contact-endpoint "$ALERT_EMAIL"
# one exists for another address: Lem's Lightsail alarms will go there. Either accept that, or agree with its owner
# to change it (delete-contact-method, then create): it changes every Lightsail alarm in the region.
```

Confirm both emails (SNS's "AWS Notification - Subscription Confirmation" and Lightsail's
verification) before going on: an unconfirmed subscription delivers nothing.

## 2. The key pair and the two instances

```sh
# once (check: aws lightsail get-key-pair --key-pair-name lem-owner). Lightsail takes ssh-rsa keys only.
ssh-keygen -t rsa -b 4096 -f ~/.ssh/lem-owner -C lem-owner      # if you have no RSA key for this
aws lightsail import-key-pair --key-pair-name lem-owner --public-key-base64 file://~/.ssh/lem-owner.pub
aws lightsail get-key-pair --key-pair-name lem-owner --query 'keyPair.fingerprint'

# once each (check: aws lightsail get-instances --query 'instances[].name')
for name in lem-cp lem-turn-2; do       # both micro_3_0 (the TURN instance: see "The resources at a glance")
  aws lightsail create-instances --instance-names "$name" --availability-zone us-west-2a \
    --blueprint-id ubuntu_24_04 --bundle-id micro_3_0 --key-pair-name lem-owner \
    --ip-address-type ipv4 --tags key=project,value=lem
done
aws lightsail get-instances --query 'instances[].[name,state.name,bundleId,ipAddressType]' --output table
```

`--public-key-base64 file://…` passes the OpenSSH public key line, which Lightsail accepts (first
deployment, 2026-11-29). The fingerprint `get-key-pair` prints for an imported key is the MD5 of
the key's DER encoding, not OpenSSH's (`ssh-keygen -lf -E md5` prints another value). Compare with:

```sh
ssh-keygen -e -f ~/.ssh/lem-owner.pub -m PEM | openssl rsa -RSAPublicKey_in -outform DER 2>/dev/null | openssl md5 -c
#   the same colon-separated hex as get-key-pair's fingerprint
```

No launch script (user data): nothing secret may go there (it is readable through the instance
metadata), and provisioning is done over SSH in step 5.

## 2b. The tag budget, a report (24 hours after step 2)

A cost-allocation tag key can be activated only once resources carry it, and AWS takes up to 24
hours to offer it; it counts only usage after activation. So, a day after step 2:

```sh
aws ce list-cost-allocation-tags --tag-keys project --query 'CostAllocationTags[].[TagKey,Status]' --output text
#   "project Inactive": activate it (re-runnable). Nothing printed yet: wait, and try again later.
aws ce update-cost-allocation-tags-status --cost-allocation-tags-status TagKey=project,Status=Active
# once (check: aws budgets describe-budgets --account-id "$ACCOUNT_ID"); $notify is from step 1
aws budgets create-budget --account-id "$ACCOUNT_ID" \
  --budget '{"BudgetName":"lem-monthly","BudgetLimit":{"Amount":"30","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST",
             "CostFilters":{"TagKeyValue":["user:project$lem"]}}' \
  --notifications-with-subscribers "$notify"
```

A day or two later, check that it shows the instances' cost (`aws budgets describe-budget
--account-id "$ACCOUNT_ID" --budget-name lem-monthly --query Budget.CalculatedSpend`). It is a
report of Lem's tagged share; the guards are step 1's.

## 3. Static IPs, instance metadata, transfer alarms

```sh
# static IP, then its instance (the TURN instance's name differs: lem-turn-2)
for pair in lem-cp-ip:lem-cp lem-turn-ip:lem-turn-2; do
  ip=${pair%%:*} name=${pair#*:}
  aws lightsail allocate-static-ip --static-ip-name "$ip"                                          # once
  aws lightsail attach-static-ip --static-ip-name "$ip" --instance-name "$name"                    # re-runnable
  aws lightsail update-instance-metadata-options --instance-name "$name" \
    --http-tokens required --http-endpoint enabled --http-put-response-hop-limit 1                 # re-runnable
done
CP_IP=$(aws lightsail get-static-ip --static-ip-name lem-cp-ip --query staticIp.ipAddress --output text)
TURN_IP=$(aws lightsail get-static-ip --static-ip-name lem-turn-ip --query staticIp.ipAddress --output text)
echo "CP $CP_IP  TURN $TURN_IP"

alarm() { # instance threshold-bytes (put-alarm is re-runnable: it replaces the alarm of that name)
  aws lightsail put-alarm --alarm-name "$1-network-out" --monitored-resource-name "$1" \
    --metric-name NetworkOut --comparison-operator GreaterThanOrEqualToThreshold --threshold "$2" \
    --evaluation-periods 3 --datapoints-to-alarm 2 --treat-missing-data notBreaching \
    --contact-protocols Email --notification-triggers ALARM OK --notification-enabled
}
alarm lem-cp 1000000000
alarm lem-turn-2 3000000000
```

The transfer alarms go up as soon as the instances exist: traffic, and cost, can start before DNS.
The instances were created IPv4 only, so the IPv6 firewall, whose default opens SSH to everyone,
does not exist. Keep it so: no AAAA records (ADR-0006 §4.1).

## 4. The instance firewalls (re-runnable)

`put-instance-public-ports` replaces every rule of the instance at once (and closes the default
open SSH). `lightsail-connect` keeps the browser SSH of the Lightsail console working: the way back
in when `OWNER_IP` changes.

```sh
aws lightsail put-instance-public-ports --instance-name lem-cp --port-infos '[
  {"fromPort":22,"toPort":22,"protocol":"tcp","cidrs":["'"$OWNER_IP"'/32"],"cidrListAliases":["lightsail-connect"]},
  {"fromPort":80,"toPort":80,"protocol":"tcp","cidrs":["0.0.0.0/0"]},
  {"fromPort":443,"toPort":443,"protocol":"tcp","cidrs":["0.0.0.0/0"]}]'

aws lightsail put-instance-public-ports --instance-name lem-turn-2 --port-infos '[
  {"fromPort":22,"toPort":22,"protocol":"tcp","cidrs":["'"$OWNER_IP"'/32"],"cidrListAliases":["lightsail-connect"]},
  {"fromPort":80,"toPort":80,"protocol":"tcp","cidrs":["0.0.0.0/0"]},
  {"fromPort":443,"toPort":443,"protocol":"tcp","cidrs":["0.0.0.0/0"]},
  {"fromPort":3478,"toPort":3478,"protocol":"udp","cidrs":["0.0.0.0/0"]},
  {"fromPort":49160,"toPort":49999,"protocol":"udp","cidrs":["0.0.0.0/0"]},
  {"fromPort":9201,"toPort":9201,"protocol":"tcp","cidrs":["0.0.0.0/0"]}]'

for name in lem-cp lem-turn-2; do aws lightsail get-instance-port-states --instance-name "$name" --output table; done
```

What each port is: CP 80 redirects `app.lem.gg` to HTTPS and answers nothing else; CP 443 is nginx
(dashboard, API, the label hosts). TURN 80 is lego's HTTP-01 listener, only while `lem-renew`
runs (otherwise closed at the host); TURN 443 is `turns:`; UDP 3478 is STUN and `turn:`; UDP
49160-49999 is coturn's relay range (840 ports); TCP 9201 is the warning listener the
`lem-turn-warning` health check connects to (it answers 204 and nothing else). The Lightsail
firewall does not filter the private network between the two instances, nor anything outbound:
the hosts' own nftables table does the former (`LEM_PRIVATE_DROP=172.26.0.0/16`, us-west-2's
Lightsail VPC).

## 5. Provision both instances (on each, over SSH)

Follow [`deploy.md`](deploy.md) "Provisioning" for each instance: copy the bundle to `/opt/lem`,
write `/etc/lem/lem.env`, run `sudo /opt/lem/deploy/host/provision.sh` (it refuses a host account
holding one of the containers' uids, an existing `daemon.json` that differs, or Ubuntu's
`docker.io`). On the CP instance `lem.env` holds `LEM_AWS_HOSTED_ZONE_ID=$ZONE_ID` and
`LEM_CP_PUBLIC_IP=$CP_IP`.

## 6. The IAM user and its scoped Route 53 policy (CP instance only)

The CP's lego writes TXT records at the two `_acme-challenge` names and nothing else, and only from
the CP's static IP (ADR-0006 §4.2; review deploy-bundle-1 S1). Render the policy on the CP instance
(the zone id, the two names and the address come from `lem.env`) and bring it back:

```sh
ssh ubuntu@"$CP_IP" sudo /opt/lem/deploy/bin/lem-render iam-policy > route53-acme-policy.json
cat route53-acme-policy.json   # ChangeResourceRecordSets on hostedzone/$ZONE_ID only when every name is
                               # _acme-challenge.app.lem.gg or _acme-challenge.u.lem.gg, every type TXT, every
                               # action UPSERT or DELETE; ListResourceRecordSets on the zone; GetChange on
                               # change/*; every statement only from $CP_IP/32. No ListHostedZonesByName.
aws iam create-user --user-name lem-cp-dns01 --tags Key=project,Value=lem                 # once
aws iam put-user-policy --user-name lem-cp-dns01 --policy-name lem-cp-dns01-route53 \
  --policy-document file://route53-acme-policy.json                                       # re-runnable
aws iam create-access-key --user-name lem-cp-dns01 \
  --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text |
  { read -r id secret; printf '[default]\naws_access_key_id = %s\naws_secret_access_key = %s\n' "$id" "$secret"; } |
  ssh ubuntu@"$CP_IP" 'sudo install -m 0600 -o 64101 -g 64101 /dev/stdin /etc/lem/secrets/lego/aws-credentials'   # once
```

The key never touches the workstation's disk or shell history. **If the SSH half fails**, the
key was created and is now lost: `aws iam list-access-keys --user-name lem-cp-dns01`, then
`aws iam delete-access-key --user-name lem-cp-dns01 --access-key-id <that id>` before trying again
(a user holds at most two keys).

The bundle test runs lego against a fake Route 53 that enforces this same rendered policy: every
call lego makes is allowed, and an A record, a TXT at another name, a CREATE, the same change from
another address, and a zone listing are refused; each condition removed in turn lets its call
through. Route 53 documents `aws:SourceIp` for its IAM conditions ("you can use the `aws:SourceIp`
condition key to check the requester's IP address before allowing an action to be performed",
https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/specifying-rrset-conditions.html), and IAM
says the key is in every request except through a VPC endpoint
(https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html). lego
calls Route 53's public endpoint from the CP's static address. If the address Route 53 sees were
another, the first staging `lem-renew` in step 8 would get AccessDenied, before any DNS or user
exists: correct the address in `lem.env` and render the policy again. That run proves the allowed
side; the drill can prove the refused side (the same key from another address).

Rotation, every 90 days: `aws iam create-access-key` again into the same file (as above), run
`sudo /opt/lem/deploy/bin/lem-renew` once to see it work, then delete the old key
(`list-access-keys`, `delete-access-key`).

## 7. The TURN name (before the TURN certificate)

HTTP-01 needs `turn.lem.gg` to point at the TURN instance; this record does not expose the
dashboard, so it can go first (**once**: `CREATE` fails if it exists).

```sh
aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch '{"Changes":[
  {"Action":"CREATE","ResourceRecordSet":{"Name":"turn.lem.gg.","Type":"A","TTL":300,"ResourceRecords":[{"Value":"'"$TURN_IP"'"}]}}]}'
```

## 8. ACME accounts, then CAA, then certificates

On each instance, with `LEM_ACME_SERVER` at the **staging** URL (lem.env's default), register the
account; then switch `/etc/lem/lem.env` to the production URL and register again. Then print the
CAA record values from the accounts lego now holds (never type a URI by hand):

```sh
ssh ubuntu@"$CP_IP" sudo /opt/lem/deploy/bin/lem-acme-account          # staging, then again after switching to production
ssh ubuntu@"$TURN_IP" sudo /opt/lem/deploy/bin/lem-acme-account        # staging, then again after switching to production
ssh ubuntu@"$CP_IP" sudo /opt/lem/deploy/bin/lem-acme-account --print > caa-cp.txt
ssh ubuntu@"$TURN_IP" sudo /opt/lem/deploy/bin/lem-acme-account --print > caa-turn.txt
cat caa-cp.txt caa-turn.txt     # "account <uri>" per account, then "CAA <name>. 0 issue|issuewild "<value>"" lines
```

**Copy both instances' ACME accounts off the host now**, encrypted to your own key: a rebuilt TURN
instance needs its accounts back before it asks for a certificate, or its CAA records refuse it
(review deploy-bundle-1 M2). `age` is in Ubuntu's archive; the key is yours, on your workstation
(and in your password manager), never on an instance:

```sh
# once, on the workstation: the age key (its secret half goes in the password manager too)
[ -f ~/.age/lem.key ] || { mkdir -p -m 0700 ~/.age && age-keygen -o ~/.age/lem.key && age-keygen -y ~/.age/lem.key > ~/.age/lem.pub; }
# re-runnable: run on the workstation; the tar is made on the host and encrypted here
for h in "$CP_IP" "$TURN_IP"; do
  ssh ubuntu@"$h" 'sudo tar -C /var/lib/lem/lego -cf - accounts' | age -r "$(cat ~/.age/lem.pub)" > "lego-accounts-$h.tar.age"
done
```

Publish the CAA records (**once**, `CREATE`): each instance prints its own Route 53 change batch,
built from the same accounts:

```sh
for h in "$CP_IP" "$TURN_IP"; do
  batch=$(ssh ubuntu@"$h" sudo /opt/lem/deploy/bin/lem-acme-account --route53-batch)
  # jq -e: anything but a JSON batch (an error message, nothing at all) stops here
  echo "$batch" | jq -e '.Changes | length > 0' >/dev/null || { echo "not a change batch from $h: $batch"; break; }
  echo "$batch" | jq .   # CP: app.lem.gg. (issue x2) and u.lem.gg. (issue x2, issuewild x2); TURN: turn.lem.gg. (issue x2)
  # (frames on a domain of their own, LEM_ORIGIN_ACME_CNAME set: the CP's batch is app.lem.gg.'s only,
  #  and --route53-batch-origin prints the frames' for their zone: frame-domain.md)
  aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch "$batch"
done
dig +short CAA app.lem.gg; dig +short CAA u.lem.gg; dig +short CAA turn.lem.gg
```

The bundle test checks that these lines name each registered account with the right method at the
right names (pebble checks no CAA, so issuance under CAA is first proven by the staging run below).

Then certificates, staging first: set `LEM_ACME_SERVER` back to staging on both instances and run
`sudo /opt/lem/deploy/bin/lem-renew`; when both succeed, set production and run, on each instance,
**inside `tmux`** (so that an SSH drop or a stray Ctrl-C never reaches the run), and **outside the
renewal timer's windows**, 04:00-06:00 and 16:00-18:00 in the host's time zone (UTC on Lightsail;
`lem-renew.timer` fires at 04:00 and 16:00 plus up to 2 hours; a timer run during yours refuses at
the lock and shows as a failed `lem-renew.service` until the next run):

```sh
tmux new -s lem-fresh                                         # then, inside it:
sudo /opt/lem/deploy/bin/lem-renew --fresh; echo "exit $?"     # must end "a new certificate (...)" and exit 0
# without tmux: sudo systemd-run --wait --collect --pipe /opt/lem/deploy/bin/lem-renew --fresh
```

Not `--renew-force`: lego would send the staging certificate as ARI's `replaces`, which production
refuses ("path contained an Authority Key Identifier that did not match a known issuer"), and on
the TURN host it first slept a random 6 minutes (first deployment, 2026-11-29). `--fresh` moves
this instance's certificate files aside (`/var/lib/lem/lego/certificates.replaced/`), issues as
for a first certificate, and moves them back (and checks they are back) if lego fails or the run
is interrupted; a leftover from an interrupted run is put back first, and one `lem-renew` runs at a
time (a lock). `lem-renew` exits non-zero whenever
lego fails, and reloads nothing then, so the `echo` shows the outcome. By hand, the same thing is:
move `certificates/cp.*` (CP) or `certificates/turn.*` (TURN) out of `/var/lib/lem/lego/certificates/`,
then a plain `lem-renew`. From then on the timers renew.

## 9. Start, check before DNS, then publish

Start both stacks and run every pre-DNS check of [`deploy.md`](deploy.md) "First start" (the
owner's `allow`, a refused stranger with no row written, the terminator checks over
`curl --resolve`, `ss -tulpn` on both hosts, `getent passwd 10001 64101 64534` empty), and one
real browser session through a hosts entry (`$CP_IP app.lem.gg` and a few label hosts): sign in,
open ten terminals and app frames, reload them all, and see no 429 in the browser's network panel
or in nginx's log (`docker logs lem-cp-nginx-1 | grep '"status":429'`). Only then publish the
dashboard's names (**once**, `CREATE`):

```sh
aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch '{"Changes":[
  {"Action":"CREATE","ResourceRecordSet":{"Name":"app.lem.gg.","Type":"A","TTL":300,"ResourceRecords":[{"Value":"'"$CP_IP"'"}]}},
  {"Action":"CREATE","ResourceRecordSet":{"Name":"\\052.u.lem.gg.","Type":"A","TTL":300,"ResourceRecords":[{"Value":"'"$CP_IP"'"}]}}]}'
dig +short app.lem.gg x1.u.lem.gg turn.lem.gg
```

(`\052` is Route 53's escape for `*`.)

## 10. Health checks and their alarms

```sh
hc() { # name config-json (once per name: check aws route53 list-health-checks first)
  local id
  id=$(aws route53 create-health-check --caller-reference "$1-$(date +%s)" --health-check-config "$2" \
    --query HealthCheck.Id --output text)
  aws route53 change-tags-for-resource --resource-type healthcheck --resource-id "$id" \
    --add-tags Key=Name,Value="$1" Key=project,Value=lem
  aws cloudwatch put-metric-alarm --region us-east-1 --alarm-name "$1" \
    --namespace AWS/Route53 --metric-name HealthCheckStatus --dimensions Name=HealthCheckId,Value="$id" \
    --statistic Minimum --period 60 --evaluation-periods 2 --datapoints-to-alarm 2 --threshold 1 \
    --comparison-operator LessThanThreshold --treat-missing-data breaching \
    --alarm-actions "$TOPIC" --ok-actions "$TOPIC" --tags Key=project,Value=lem
  echo "$1 $id"
}
hc lem-app-https '{"Type":"HTTPS","FullyQualifiedDomainName":"app.lem.gg","Port":443,"ResourcePath":"/healthz","RequestInterval":30,"FailureThreshold":3,"EnableSNI":true}'
hc lem-turn-tls '{"Type":"TCP","FullyQualifiedDomainName":"turn.lem.gg","Port":443,"RequestInterval":30,"FailureThreshold":3}'
hc lem-turn-warning '{"Type":"TCP","IPAddress":"'"$TURN_IP"'","Port":9201,"RequestInterval":30,"FailureThreshold":3}'
```

A second `hc` of the same name makes a second check (`delete-health-check` the extra). Route 53
does not validate certificates (ADR-0006 §9.3), so certificate expiry is the self-check's: within
14 days it turns `lem-app-https` (503) or `lem-turn-warning` (closed) red, and so does a self-check
that cannot run at all (its `OnFailure=` unit).

## 11. Snapshots

```sh
aws lightsail enable-add-on --resource-name lem-cp \
  --add-on-request 'addOnType=AutoSnapshot,autoSnapshotAddOnRequest={snapshotTimeOfDay=09:00}'   # re-runnable
aws lightsail get-auto-snapshots --resource-name lem-cp
```

09:00 UTC is 01:00 or 02:00 in Oregon, before the Sunday 03:00 maintenance window. Lightsail keeps
the 7 newest automatic snapshots and **deletes all of them with the instance**: the weekly copy to
a manual snapshot ([`backup-restore.md`](backup-restore.md) "The weekly copy") is what survives a
deleted `lem-cp`. The TURN instance has no snapshots: it is rebuilt (ADR-0006 §9.1), with its ACME
accounts restored from step 8's encrypted copy.

## 12. Check that everything exists

```sh
for b in lem-lightsail lem-monthly; do
  aws budgets describe-budget --account-id "$ACCOUNT_ID" --budget-name "$b" --query 'Budget.[BudgetName,BudgetLimit.Amount,CostFilters,CalculatedSpend.ActualSpend.Amount]'
done
aws ce get-anomaly-subscriptions --query 'AnomalySubscriptions[?SubscriptionName==`lem-anomalies`].[Frequency,Subscribers[0].Status]'
aws lightsail get-instances --query 'instances[].[name,bundleId,publicIpAddress,ipAddressType,metadataOptions.httpTokens]' --output table
aws lightsail get-static-ips --query 'staticIps[?starts_with(name,`lem-`)].[name,ipAddress,attachedTo]' --output table
aws lightsail get-alarms --query 'alarms[?starts_with(name,`lem-`)].[name,metricName,threshold,state]' --output table
aws iam list-user-policies --user-name lem-cp-dns01
aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" \
  --query "ResourceRecordSets[?contains(Name,'app.lem.gg') || contains(Name,'u.lem.gg') || contains(Name,'turn.lem.gg')].[Name,Type,TTL]" --output table
aws route53 list-health-checks --query 'HealthChecks[].[Id,HealthCheckConfig.Type,HealthCheckConfig.FullyQualifiedDomainName,HealthCheckConfig.IPAddress,HealthCheckConfig.Port]' --output table
aws cloudwatch describe-alarms --region us-east-1 --alarm-name-prefix lem- --query 'MetricAlarms[].[AlarmName,StateValue]' --output table
diff <(aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" | jq -S .) <(jq -S . "$ZONE_BEFORE")
#   only Lem's A and CAA records may differ (ZONE_BEFORE: the one file step 0 saved)
```

## Removing it all

In this order, Lem's resources only (every name starts `lem-` or is listed here): CloudWatch
alarms (`delete-alarms --region us-east-1 --alarm-names lem-app-https lem-turn-tls lem-turn-warning`),
health checks (`delete-health-check`, by the ids `list-health-checks` shows for Lem's names), the A
and CAA records (`DELETE` with exactly the record sets created above), the Lightsail alarms
(`delete-alarm`), the auto-snapshot add-on (`disable-add-on`) and the `lem-cp-*` snapshots, static
IPs (`detach-static-ip`, `release-static-ip`), instances (`delete-instance`), the key pair
(`delete-key-pair --key-pair-name lem-owner`), the IAM key, policy and user, the SNS topic, both
budgets, the `lem-anomalies` subscription (`delete-anomaly-subscription`), the anomaly monitor only
if step 1 noted "CREATED by Lem" (`delete-anomaly-monitor`, `lem-aws-services`), and the Lightsail
contact method only if step 1 created it (`delete-contact-method --protocol Email`: it is then
Lem's alone; if it was there before, it is shared and stays). Never the zone, a shared contact
method, a monitor that was there before, or anything not named here.
