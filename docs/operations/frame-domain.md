# The frames' domain: moving the resource frames to their own domain

The dashboard frames every terminal and app on a label host under `LEM_ORIGIN_SUFFIX`
(`a<core>.<suffix>`). Where that suffix sits decides what the browser lets one do to
the other:

- **Same-site** (`app.example.org` and `*.u.example.org`): one registrable domain. Terminals and
  your own apps work. A frame can set a `Domain=example.org` cookie that the dashboard's host then
  receives, and app script's requests to the dashboard carry its session cookie, which the control
  plane refuses by `Sec-Fetch-Site`. Fine for apps you run yourself; not for
  someone else's.
- **Cross-site** (`app.example.org` and `*.example-frames.net`): two registrable domains. Neither
  residual exists. **Sharing apps with other people, and opening resources in their own tab, need
  this**, and the control plane turns them on only then: `/v1/me` says `app_sharing: true` only
  when sharing is on *and* the dashboard's registrable domain differs from a frame host's, both by
  the whole Public Suffix List and by its ICANN section alone: two names split only by a
  private-section entry (two customers of one dynamic-DNS provider, say) count as one site,
  because a browser with an older list sees them so. An IP address, `localhost` or a single-label
  name is never cross-site.

A deployment on one domain keeps working as it is, with app sharing and own tabs off; `lem-control`
logs `cp: sharing apps is off: the resource frames are on the dashboard's site` at start when
sharing is on. Nothing else changes. The rest of this page is for moving the frames to a domain of
their own. The examples move them from `*.u.example.org` to `*.example-frames.net`; put your own
names in their place.

## What users notice

- **Every app is signed out once.** An app's cookie jar, IndexedDB, `localStorage` and service
  worker belong to its origin, and the origin's host changes (`a<core>.u.example.org` →
  `a<core>.example-frames.net`; the core, and so which app is which, stays). Whatever the old
  origins kept stays in the browser, unused: nothing can clear another origin's storage without
  serving it, and the old hosts are no longer served (below). Terminals keep nothing there except
  the pinch-zoomed font size, which goes back to the default.
- **Every connection drops once**, as at any `lem-up` that changes `control.json`: terminals and
  apps reconnect by themselves. Engines reconnect too and take the new suffix from the control
  plane's `hello_ack`: nothing to do on any machine.
- **On Safari (WebKit), an app's `localStorage` lasts one browser session** once its frames are
  cross-site: WebKit keeps a third-party frame's `localStorage` for the session only. The app's
  cookies (Lem's jar), IndexedDB and its worker survive a restart there as everywhere. An app that
  keeps its login in `localStorage` is signed out each time Safari restarts; one that uses cookies
  or IndexedDB is not. Opening the app in its own tab avoids this.
- **A dashboard tab open across the switch** still has the old suffix and the old
  `frame-src`: its frames stop loading until it is reloaded. An own tab open across the switch, or
  bookmarked, is on a host no longer served: open it again from the dashboard.
- **Sign-out cannot clear what the old origins kept.** Signing out clears every frame origin the
  dashboard has used by loading its `/__bb/clear`, which needs the origin served. After the move
  the old hosts are not, so an app's session that was in an old jar stays in that browser,
  unreachable: nothing serves it, and it comes back to life only if those hosts are served again
  (a rollback). Clearing the browser's data for the old domain removes it. This is the move's one
  residual; it does not grow afterwards. **If the old suffix was a domain of its own, keep it
  registered** for this reason, so that nobody else can ever serve those origins.
- Nothing else: the dashboard's name, sign-in, machines, sharing and the Workspace layout are as
  before (`lem.origins.v1` is keyed by the core, not the host).

## Before: the domain and its records

The domain must be a registrable domain of its own (`example-frames.net`), not a public suffix of
the list's ICANN section (`lem-control` refuses `co.uk`), and not used for anything else: every
name under it is a frame.

**Do not list it on the Public Suffix List if you want own tabs for apps.** A listing makes every
label host a site of its own. An app opened in its own tab runs in a frame of the tab's shell
(`t<core>.<suffix>`), and with a listing that frame is cross-site to the shell: the browser
partitions the app's storage as it does in the Workspace, so the tab no longer gives the app its
own storage (on Safari, its `localStorage` again lasts one session). Terminal tabs are not
affected, and app sharing stays on. If you list it anyway, set `LEM_ORIGIN_SUFFIX_OWNED=yes` in
`lem.env` (control.json's `origin_suffix_owned`) when you apply, before any release can carry the
listing: without it `lem-control` refuses a suffix listed there, since on a platform's entry
(`github.io`) anyone may register a frame's name. The flag changes nothing while the suffix is not
on the list.

Its DNS can be anywhere, and lego's key never writes to it: the certificate's challenge for
`*.example-frames.net` is a CNAME into the dashboard's zone, where the key may already write.

On the CP host, prepare the new variables beside the current ones. Nothing reads this file
until the switch below:

```sh
sudo cp -p /etc/lem/lem.env /etc/lem/lem.env.before-move     # the rollback
sudo cp -p /etc/lem/lem.env /etc/lem/lem.env.next
sudoedit /etc/lem/lem.env.next
#   LEM_ORIGIN_SUFFIX=example-frames.net
#   LEM_ORIGIN_ACME_CNAME=example-frames.acme.example.org   # <label>.acme.<zone>, in the dashboard's zone
```

In **the frames' zone** (`example-frames.net`), from the workstation (Route 53 here; any DNS will
do; `CREATE` fails rather than replace anything):

```sh
FRAMES_ZONE_ID=...    # the example-frames.net hosted zone
batch=$(ssh ubuntu@"$CP_IP" sudo LEM_ENV=/etc/lem/lem.env.next /opt/lem/deploy/bin/lem-acme-account --route53-batch-origin)
echo "$batch" | jq -e '.Changes | length > 0' >/dev/null && echo "$batch" | jq .   # example-frames.net. (issue x2, issuewild x2)
aws route53 change-resource-record-sets --hosted-zone-id "$FRAMES_ZONE_ID" --change-batch "$batch"
aws route53 change-resource-record-sets --hosted-zone-id "$FRAMES_ZONE_ID" --change-batch '{"Changes":[
  {"Action":"CREATE","ResourceRecordSet":{"Name":"\\052.example-frames.net.","Type":"A","TTL":300,"ResourceRecords":[{"Value":"'"$CP_IP"'"}]}},
  {"Action":"CREATE","ResourceRecordSet":{"Name":"_acme-challenge.example-frames.net.","Type":"CNAME","TTL":300,"ResourceRecords":[{"Value":"example-frames.acme.example.org."}]}}]}'
dig +short x1.example-frames.net                          # $CP_IP
dig +short CNAME _acme-challenge.example-frames.net       # example-frames.acme.example.org.
dig +short CAA example-frames.net                         # the four values the batch printed
```

The CAA records pin the same ACME accounts as the dashboard's ([`lightsail.md`](lightsail.md)
step 8), with `issuewild` for the wildcard.

**The CAA is what makes the CNAME safe.** `LEM_ORIGIN_ACME_CNAME` must be a name kept for this
alone, shaped `<label>.acme.<zone>`: lego's key may replace every TXT record at it, so `lem-up`
refuses an apex, an `_underscore` name, the dashboard or the relay. Whoever can write that name's
TXT can pass a DNS-01 challenge for `*.example-frames.net`: lego's key without the ACME account
key, or anyone holding the dashboard's domain for a while (the domain lapsing, a deleted zone
whose delegation still points at it). What stops them is the frames' CAA, which names your ACME
account and `dns-01`. So:

- never delete the frames' CAA while `_acme-challenge.<frames' domain>` is a CNAME;
- when a frames' domain is retired, delete the CNAME first, then the CAA
  ([below](#afterwards-retiring-a-frames-domain));
- a rollback leaves both in place, which is harmless.

## The switch

One sitting, in the maintenance window. From the moment `lem.env` changes until `lem-up` has run,
nginx still serves the old names (it takes them from its container, created by the last `lem-up`),
and `lem.env` names the new ones. `lem-renew` sees the difference: run by its timer (twice a day,
live all the while), it issues nothing and fails, and `lem-selfcheck` warns; run by hand with
`--move`, it issues for the new names and does not reload nginx, which keeps the old certificate in
memory until `lem-up` replaces the container.

```sh
# 1. lego's key (Route 53): the policy now names the CNAME's target instead of _acme-challenge.u.example.org.
ssh ubuntu@"$CP_IP" sudo LEM_ENV=/etc/lem/lem.env.next /opt/lem/deploy/bin/lem-render iam-policy > route53-acme-policy.json
grep -o '"_acme-challenge[^"]*"\|"example-frames[^"]*"' route53-acme-policy.json   # _acme-challenge.app.example.org, example-frames.acme.example.org
aws iam put-user-policy --user-name lem-cp-dns01 --policy-name lem-cp-dns01-route53 \
  --policy-document file://route53-acme-policy.json

# 2. The variables, the certificate, the stack.
ssh ubuntu@"$CP_IP"
sudo cp -p /etc/lem/lem.env.next /etc/lem/lem.env
sudo /opt/lem/deploy/bin/lem-up        # refuses, and changes nothing: "the certificate does not cover
                                       # aaaaaaaaaaaaaaaaaaaaa.example-frames.net ... run deploy/bin/lem-renew --move"
sudo /opt/lem/deploy/bin/lem-renew --move   # a new certificate for app.example.org and *.example-frames.net only;
                                            # "nginx NOT reloaded ...: run lem-up now"
sudo /opt/lem/deploy/bin/lem-up        # control.json (origin_suffix) and nginx (server_name) follow
```

Run `lem-up` straight after `lem-renew --move`: until it has, a restart of nginx (an out-of-memory
kill, say) would load the new certificate under the old names.

**If `lem-renew --move` fails** (the CNAME or the CAA not yet visible, the policy not yet
attached), nothing changed on disk or in nginx. Either fix the cause and run it again, or stop for
now: put the variables back, and the policy as in the rollback's first step.

```sh
sudo cp -p /etc/lem/lem.env.before-move /etc/lem/lem.env   # lem.env and nginx agree again
sudo /opt/lem/deploy/bin/lem-selfcheck                      # no "nginx serves ..." warning
```

Do not leave `lem.env` changed overnight without `lem-up`: the timer's renewals stop (they refuse)
until the two agree again.

**If `lem-renew --move` succeeded and you back out before `lem-up` has run** (`lem-up` failed, say),
lego's directory now holds a certificate for the new names only, while nginx serves the old ones
from memory. Put the variables and the policy back as above, then run a plain `lem-renew` at once:
it issues for the restored names (`LEGO_FORCE_CERT_DOMAINS`) and reloads nginx. Until it has, a
restart of nginx would load the new names' certificate, and `lem-up` refuses.

```sh
sudo cp -p /etc/lem/lem.env.before-move /etc/lem/lem.env
sudo /opt/lem/deploy/bin/lem-renew                          # a certificate for the old names again
sudo /opt/lem/deploy/bin/lem-selfcheck                      # no warning
```

`lem-renew --move` issues a new certificate because the names changed; it names exactly
`LEM_APP_HOST` and `*.LEM_ORIGIN_SUFFIX` (`LEGO_FORCE_CERT_DOMAINS`), never the suffix left
behind. `lem-up` refuses to start nginx and `lem-control` on a certificate that does not name
both (or when it cannot check: no `openssl`), and `lem-selfcheck` warns about one. `lem-renew`
reloads nginx only onto a certificate that covers the names nginx serves.

Check, from the workstation:

```sh
curl -sS https://app.example.org/healthz                                               # ok
curl -sSI https://app.example.org/ | grep -io "frame-src[^;]*"                         # frame-src https://*.example-frames.net
curl -sS https://app.example.org/ | grep -o '<meta name="lem-origin-suffix"[^>]*>'     # content="example-frames.net"
curl -sSI https://aaaaaaaaaaaaaaaaaaaaa.example-frames.net/ | grep -i strict-transport
openssl s_client -connect "$CP_IP:443" -servername x.example-frames.net </dev/null 2>/dev/null |
  openssl x509 -noout -ext subjectAltName                                              # app.example.org, *.example-frames.net
```

Then in a browser, signed in: a terminal opens and takes input; an app opens, signs in, survives a
reload; `/v1/me` has `"app_sharing": true` (with `LEM_SHARING=on`).

## Rollback

The variables back, then the same three steps. Keep the old suffix's records until you are sure:
the rollback's certificate needs them. Under the dashboard's zone that is the `*.u.example.org` A
record and its CAA; for an old suffix that was a domain of its own, its wildcard A, its
`_acme-challenge` CNAME and its CAA.

```sh
ssh ubuntu@"$CP_IP" sudo LEM_ENV=/etc/lem/lem.env.before-move /opt/lem/deploy/bin/lem-render iam-policy > route53-acme-policy.json
aws iam put-user-policy --user-name lem-cp-dns01 --policy-name lem-cp-dns01-route53 \
  --policy-document file://route53-acme-policy.json
ssh ubuntu@"$CP_IP"
sudo cp -p /etc/lem/lem.env.before-move /etc/lem/lem.env
sudo /opt/lem/deploy/bin/lem-renew --move && sudo /opt/lem/deploy/bin/lem-up
```

The same window as the switch's, guarded the same way: the timer's `lem-renew` refuses while
`lem.env` and nginx disagree, and `--move` does not reload nginx.

Users see the move in reverse: apps signed out once more (their old origins' data, if still in the
browser, comes back with them), connections dropped once. Let's Encrypt allows five certificates
for the same names a week: a move and a rollback use two.

## Afterwards

Once the move has held (a renewal cycle, say), remove what only the old suffix used, and
`/etc/lem/lem.env.before-move` and `.next` on the host. The key's policy already no longer names
the old challenge name. An old frame host then no longer resolves: a link to one, or an app's
bookmark, fails as any unknown name does.

- **An old suffix under the dashboard's zone** (`u.example.org`): delete the `*.u.example.org` A
  record and the `u.example.org` CAA record set together (`DELETE` with the exact record set
  `list-resource-record-sets` prints; never the CAA alone while the A record stays).
- **An old suffix that was a domain of its own**: as below.

### Afterwards: retiring a frames domain

In the old domain's own zone, in this order:

1. the `_acme-challenge.<old domain>` CNAME and the `*.<old domain>` A record (`DELETE` with the
   exact record sets `list-resource-record-sets` prints);
2. then the CAA, last: never while the CNAME stays (above).

**Keep the registration**, and renew it: the domain serves nothing and is never used for anything
again, because the old origins' data is still in browsers.

## Your DNS provider

`LEM_ORIGIN_ACME_CNAME` names a name of the shape `<label>.acme.<zone>` in the zone lego's DNS
provider already writes (the dashboard's), used for nothing else, with the frames' CAA in place as
above. Without it, lego writes `_acme-challenge.<suffix>` itself, which works only when your DNS
provider's credentials can reach the frames' zone too. The bundle test
(`scripts/bundle-test.sh`) runs this layout, the rollback and the move again
(`deploy/test/README.md`).
