# The frames' domain: moving the resource frames to their own domain

The dashboard frames every terminal and app on a label host under `LEM_ORIGIN_SUFFIX`
(`a<core>.<suffix>`, ADR-0003 §3). Where that suffix sits decides what the browser lets one do to
the other:

- **Same-site** (`app.example.org` and `*.u.example.org`): one registrable domain. Terminals and
  your own apps work. A frame can set a `Domain=example.org` cookie that the dashboard's host then
  receives, and app script's requests to the dashboard carry its session cookie, which the control
  plane refuses by `Sec-Fetch-Site` (ADR-0003 §8.1). Fine for apps you run yourself; not for
  someone else's.
- **Cross-site** (`app.lem.gg` and `*.lemhost.app`): two registrable domains. Neither residual
  exists. **Sharing apps with other people (ADR-0013) needs this**, and the control plane turns it
  on only then: `/v1/me` says `app_sharing: true` only when sharing is on *and* the dashboard's
  registrable domain (by the Public Suffix List) differs from the suffix's (ADR-0013 §7.1). An IP
  address, `localhost` or a single-label name is never cross-site.

A self-hosted deployment on one domain keeps working as it is, with app sharing off; `lem-control`
logs `cp: sharing apps is off: the resource frames are on the dashboard's site` at start when
sharing is on. Nothing else changes. The rest of this page is for moving the frames to a domain of
their own, on the hosted service (`u.lem.gg` → `lemhost.app`) or yours.

## What users notice

- **Every app is signed out once.** An app's cookie jar, IndexedDB, `localStorage` and service
  worker belong to its origin, and the origin's host changes (`a<core>.u.lem.gg` →
  `a<core>.lemhost.app`; the core, and so which app is which, stays). Whatever the old origins
  kept stays in the browser, unused: nothing can clear another origin's storage without serving
  it, and the old hosts are no longer served (below). Terminals keep nothing there except the
  pinch-zoomed font size, which goes back to the default.
- **Every connection drops once**, as at any `lem-up` that changes `control.json`: terminals and
  apps reconnect by themselves. Engines reconnect too and take the new suffix from the control
  plane's `hello_ack`: nothing to do on any machine.
- **On Safari (WebKit), an app's `localStorage` lasts one browser session** once its frames are
  cross-site: WebKit keeps a third-party frame's `localStorage` for the session only (measured
  with Playwright's WebKit, `frame-site.spec.ts`). The app's cookies (Lem's jar), IndexedDB and
  its worker survive a restart there as everywhere. An app that keeps its login in `localStorage`
  is signed out each time Safari restarts; one that uses cookies or IndexedDB is not.
- **A dashboard tab open across the switch** still has the old suffix and the old
  `frame-src`: its frames stop loading until it is reloaded.
- Nothing else: the dashboard's name, sign-in, machines, sharing and the workspace layout are as
  before (`lem.origins.v1` is keyed by the core, not the host).

## Before: the domain and its records

The domain must be a registrable domain of its own (`lemhost.app`), not on the Public Suffix List
(`lem-control` refuses a suffix that is a public suffix), and not used for anything else: every
name under it is a frame. Its DNS can be anywhere, and lego's key never writes to it: the
certificate's challenge for `*.lemhost.app` is a CNAME into the dashboard's zone, where the key
may already write.

On the CP instance, prepare the new variables beside the current ones. Nothing reads this file
until the switch below:

```sh
sudo cp -p /etc/lem/lem.env /etc/lem/lem.env.before-move     # the rollback
sudo cp -p /etc/lem/lem.env /etc/lem/lem.env.next
sudoedit /etc/lem/lem.env.next
#   LEM_ORIGIN_SUFFIX=lemhost.app
#   LEM_ORIGIN_ACME_CNAME=lemhost-app.acme.lem.gg   # any free name in LEM_AWS_HOSTED_ZONE_ID's zone
```

In **the frames' zone** (`lemhost.app`), from the workstation (Route 53 here; any DNS will do; `CREATE`
fails rather than replace anything):

```sh
FRAMES_ZONE_ID=...    # the lemhost.app hosted zone
batch=$(ssh ubuntu@"$CP_IP" sudo LEM_ENV=/etc/lem/lem.env.next /opt/lem/deploy/bin/lem-acme-account --route53-batch-origin)
echo "$batch" | jq -e '.Changes | length > 0' >/dev/null && echo "$batch" | jq .   # lemhost.app. (issue x2, issuewild x2)
aws route53 change-resource-record-sets --hosted-zone-id "$FRAMES_ZONE_ID" --change-batch "$batch"
aws route53 change-resource-record-sets --hosted-zone-id "$FRAMES_ZONE_ID" --change-batch '{"Changes":[
  {"Action":"CREATE","ResourceRecordSet":{"Name":"\\052.lemhost.app.","Type":"A","TTL":300,"ResourceRecords":[{"Value":"'"$CP_IP"'"}]}},
  {"Action":"CREATE","ResourceRecordSet":{"Name":"_acme-challenge.lemhost.app.","Type":"CNAME","TTL":300,"ResourceRecords":[{"Value":"lemhost-app.acme.lem.gg."}]}}]}'
dig +short x1.lemhost.app                          # $CP_IP
dig +short CNAME _acme-challenge.lemhost.app       # lemhost-app.acme.lem.gg.
dig +short CAA lemhost.app                         # the four values the batch printed
```

The CAA records pin the same ACME accounts as `app.lem.gg`'s (`lightsail.md` step 9), with
`issuewild` for the wildcard.

## The switch

One sitting, in the maintenance window: from the moment `lem.env` changes, the renewal timer
would ask for the new names, and until `lem-up` has run nginx still serves the old ones.

```sh
# 1. lego's key: the policy now names the CNAME's target instead of _acme-challenge.u.lem.gg.
ssh ubuntu@"$CP_IP" sudo LEM_ENV=/etc/lem/lem.env.next /opt/lem/deploy/bin/lem-render iam-policy > route53-acme-policy.json
grep -o '"_acme-challenge[^"]*"\|"lemhost-app[^"]*"' route53-acme-policy.json   # _acme-challenge.app.lem.gg, lemhost-app.acme.lem.gg
aws iam put-user-policy --user-name lem-cp-dns01 --policy-name lem-cp-dns01-route53 \
  --policy-document file://route53-acme-policy.json

# 2. The variables, the certificate, the stack.
ssh ubuntu@"$CP_IP"
sudo cp -p /etc/lem/lem.env.next /etc/lem/lem.env
sudo /opt/lem/deploy/bin/lem-up        # refuses, and changes nothing: "the certificate does not cover
                                       # aaaaaaaaaaaaaaaaaaaaa.lemhost.app ... run deploy/bin/lem-renew"
sudo /opt/lem/deploy/bin/lem-renew     # a new certificate for app.lem.gg and *.lemhost.app only
sudo /opt/lem/deploy/bin/lem-up        # control.json (origin_suffix) and nginx (server_name) follow
```

`lem-renew` issues a new certificate because the names changed; it names exactly
`LEM_APP_HOST` and `*.LEM_ORIGIN_SUFFIX` (`LEGO_FORCE_CERT_DOMAINS`), never the suffix left
behind. `lem-up` refuses to start nginx and `lem-control` on a certificate that does not name
both, and `lem-selfcheck` warns about one.

Check, from the workstation:

```sh
curl -sS https://app.lem.gg/healthz                                               # ok
curl -sSI https://app.lem.gg/ | grep -io "frame-src[^;]*"                         # frame-src https://*.lemhost.app
curl -sS https://app.lem.gg/ | grep -o '<meta name="lem-origin-suffix"[^>]*>'     # content="lemhost.app"
curl -sSI https://aaaaaaaaaaaaaaaaaaaaa.lemhost.app/ | grep -i strict-transport
openssl s_client -connect "$CP_IP:443" -servername x.lemhost.app </dev/null 2>/dev/null |
  openssl x509 -noout -ext subjectAltName                                         # app.lem.gg, *.lemhost.app
```

Then in a browser, signed in: a terminal opens and takes input; an app opens, signs in, survives a
reload; `/v1/me` has `"app_sharing": true` (with `LEM_SHARING=on`).

## Rollback

The variables back, then the same three steps. Keep the old suffix's `*.u.lem.gg` A record and
its CAA until you are sure: the rollback's certificate needs them.

```sh
ssh ubuntu@"$CP_IP" sudo LEM_ENV=/etc/lem/lem.env.before-move /opt/lem/deploy/bin/lem-render iam-policy > route53-acme-policy.json
aws iam put-user-policy --user-name lem-cp-dns01 --policy-name lem-cp-dns01-route53 \
  --policy-document file://route53-acme-policy.json
ssh ubuntu@"$CP_IP"
sudo cp -p /etc/lem/lem.env.before-move /etc/lem/lem.env
sudo /opt/lem/deploy/bin/lem-renew && sudo /opt/lem/deploy/bin/lem-up
```

Users see the move in reverse: apps signed out once more (their old origins' data, if still in the
browser, comes back with them), connections dropped once. Let's Encrypt allows five certificates
for the same names a week: a move and a rollback use two.

## Afterwards

Once the move has held (a renewal cycle, say), remove what only the old suffix used: in the
dashboard's zone, the `*.u.lem.gg` A record and the `u.lem.gg` CAA record set (`DELETE` with the
exact record set `list-resource-record-sets` prints), and `/etc/lem/lem.env.before-move` and
`.next` on the instance. The key's policy already no longer names `_acme-challenge.u.lem.gg`. An
old frame host then no longer resolves: a link to one, or an app's bookmark, fails as any unknown
name does.

## A self-hosted deployment

The same steps with your names: a second domain (`example-frames.net`), its records wherever its
DNS is, and `LEM_ORIGIN_ACME_CNAME` set to a name in the zone lego's DNS provider already writes
(the dashboard's). Without it, lego writes `_acme-challenge.<suffix>` itself, which works only when
your DNS provider's credentials can reach the frames' zone too. The bundle test
(`scripts/bundle-test.sh`) runs this layout, the rollback and the move again
(`deploy/test/README.md`).
