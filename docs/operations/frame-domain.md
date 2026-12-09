# The frames' domain: moving the resource frames to their own domain

The dashboard frames every terminal and app on a label host under `LEM_ORIGIN_SUFFIX`
(`a<core>.<suffix>`, ADR-0003 §3). Where that suffix sits decides what the browser lets one do to
the other:

- **Same-site** (`app.example.org` and `*.u.example.org`): one registrable domain. Terminals and
  your own apps work. A frame can set a `Domain=example.org` cookie that the dashboard's host then
  receives, and app script's requests to the dashboard carry its session cookie, which the control
  plane refuses by `Sec-Fetch-Site` (ADR-0003 §8.1). Fine for apps you run yourself; not for
  someone else's.
- **Cross-site** (`app.lem.gg` and `*.lemhosted.app`): two registrable domains. Neither residual
  exists. **Sharing apps with other people (ADR-0013) needs this**, and the control plane turns it
  on only then: `/v1/me` says `app_sharing: true` only when sharing is on *and* the dashboard's
  registrable domain differs from a frame host's (ADR-0013 §7.1), both by the whole Public Suffix
  List and by its ICANN section alone: two names split only by a private-section entry (two
  customers of one dynamic-DNS provider, say) count as one site, because a browser with an older
  list sees them so. An IP address, `localhost` or a single-label name is never cross-site.

A self-hosted deployment on one domain keeps working as it is, with app sharing off; `lem-control`
logs `cp: sharing apps is off: the resource frames are on the dashboard's site` at start when
sharing is on. Nothing else changes. The rest of this page is for moving the frames to a domain of
their own, on the hosted service or yours.

The hosted service has moved twice: `u.lem.gg` → `lemhost.app` on 2026-12-07, then `lemhost.app` →
`lemhosted.app` on 2026-12-09. Its frames and own tabs (ADR-0014) are on `*.lemhosted.app`;
`lemhost.app` is retired and stays registered. The worked example below is the first move, as it
was run; [the second move](#the-second-move-lemhostapp--lemhostedapp-2026-12-09) says what
differed when the suffix left behind was itself a domain of its own.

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
- **Sign-out cannot clear what the old origins kept.** Signing out clears every frame origin the
  dashboard has used (ADR-0003 §9.4) by loading its `/__bb/clear`, which needs the origin served.
  After the move the old hosts are not, so an app's session that was in a `a<core>.u.lem.gg` jar
  before the move stays in that browser, unreachable: nothing serves it, and it comes back to life
  only if those hosts are served again (a rollback). On a shared computer, clearing the browser's
  data for `lem.gg` removes it. This is the move's one residual; it does not grow afterwards. The
  second move left the same residual on `*.lemhost.app`, and that domain stays registered because
  of it ([below](#the-second-move-lemhostapp--lemhostedapp-2026-12-09)).
- Nothing else: the dashboard's name, sign-in, machines, sharing and the workspace layout are as
  before (`lem.origins.v1` is keyed by the core, not the host).

## Before: the domain and its records

The domain must be a registrable domain of its own (`lemhost.app`), not a public suffix of the
list's ICANN section (`lem-control` refuses `co.uk`), and not used for anything else: every name
under it is a frame. Listing it in the list's private section (ADR-0013 Q4) is fine, before or
after the move, with `LEM_ORIGIN_SUFFIX_OWNED=yes` in `lem.env` (control.json's
`origin_suffix_owned`) set when you apply, before any release can carry the listing: without it
`lem-control` refuses a suffix listed there, since on a platform's entry (`github.io`) anyone may
register a frame's name. With it, `lem-control` starts and app sharing stays on (the site is a frame
host's, which a listing only separates further; `internal/cp/config` tests this with real
private-section entries). The flag changes nothing while the suffix is not on the list. Its DNS can be anywhere, and lego's key never writes to it: the
certificate's challenge for `*.lemhost.app` is a CNAME into the dashboard's zone, where the key
may already write.

On the CP instance, prepare the new variables beside the current ones. Nothing reads this file
until the switch below:

```sh
sudo cp -p /etc/lem/lem.env /etc/lem/lem.env.before-move     # the rollback
sudo cp -p /etc/lem/lem.env /etc/lem/lem.env.next
sudoedit /etc/lem/lem.env.next
#   LEM_ORIGIN_SUFFIX=lemhost.app
#   LEM_ORIGIN_ACME_CNAME=lemhost-app.acme.lem.gg   # <label>.acme.<zone>, in LEM_AWS_HOSTED_ZONE_ID's zone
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

**The CAA is what makes the CNAME safe.** `LEM_ORIGIN_ACME_CNAME` must be a name kept for this
alone, shaped `<label>.acme.<zone>`: lego's key may replace every TXT record at it, so `lem-up`
refuses an apex, an `_underscore` name, the dashboard or the relay. Whoever can write that name's
TXT can pass a DNS-01 challenge for `*.lemhost.app`: lego's key without the ACME account key, or
anyone holding `lem.gg` for a while (the domain lapsing, a deleted Route 53 zone whose delegation
still points at it). What stops them is `lemhost.app`'s CAA, which names Lem's ACME account and
`dns-01`. So:

- never delete the frames' CAA while `_acme-challenge.lemhost.app` is a CNAME;
- when the frames' domain is retired, delete the CNAME first, then the CAA (as
  [after the second move](#afterwards-retiring-a-frames-domain));
- a rollback leaves both in place, which is harmless.

## The switch

One sitting, in the maintenance window. From the moment `lem.env` changes until `lem-up` has run,
nginx still serves the old names (it takes them from its container, created by the last `lem-up`),
and `lem.env` names the new ones. `lem-renew` sees the difference: run by its timer (twice a day,
live all the while), it issues nothing and fails, and `lem-selfcheck` warns; run by hand with
`--move`, it issues for the new names and does not reload nginx, which keeps the old certificate in
memory until `lem-up` replaces the container.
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
                                       # aaaaaaaaaaaaaaaaaaaaa.lemhost.app ... run deploy/bin/lem-renew --move"
sudo /opt/lem/deploy/bin/lem-renew --move   # a new certificate for app.lem.gg and *.lemhost.app only;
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
its CAA until you are sure: the rollback's certificate needs them. (When the old suffix is a domain
of its own, as on the second move, that is its wildcard A, its `_acme-challenge` CNAME and its CAA.)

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

Once the move has held (a renewal cycle, say), remove what only the old suffix used: in the
dashboard's zone, the `*.u.lem.gg` A record and the `u.lem.gg` CAA record set together (`DELETE`
with the exact record set `list-resource-record-sets` prints; never the CAA alone while the A
record stays), and `/etc/lem/lem.env.before-move` and `.next` on the instance. The key's policy already no longer names `_acme-challenge.u.lem.gg`. An
old frame host then no longer resolves: a link to one, or an app's bookmark, fails as any unknown
name does. That is for an old suffix under the dashboard's zone; an old suffix that was a domain
of its own is retired as [below](#afterwards-retiring-a-frames-domain).

## The second move: `lemhost.app` → `lemhosted.app` (2026-12-09)

*Added 2026-12-09.* The hosted service moved its resource frames and own-tab shells again, from
`*.lemhost.app` to `*.lemhosted.app`, by the steps above with `lemhosted.app` as the new suffix:
its own zone with the CAA batch, the wildcard A and `_acme-challenge.lemhosted.app` as a CNAME to
a new `LEM_ORIGIN_ACME_CNAME`, `lemhosted-app.acme.lem.gg`, kept for that alone; the key's policy,
`lem.env`, `lem-renew --move` and `lem-up` as in the switch; the same checks with `lemhosted.app`
in place of `lemhost.app`. `lemhosted.app` was free for this because publishing (ADR-0011) was withdrawn on
2026-12-08.

What differed:

- **The suffix left behind was a domain of its own**, not a name in the dashboard's zone. Its
  records (the wildcard A, the `_acme-challenge` CNAME and the CAA) are in the `lemhost.app` zone,
  and the rollback needs all three until the move has held.
- **Own tabs** (ADR-0014) move with the frames: a resource's own tab is on `t<core>.lemhosted.app`.
  One open across the switch, or bookmarked on a `lemhost.app` host, is on a host no longer
  served: open it again from the dashboard.
- **The residual is on `*.lemhost.app`.** Whatever browsers kept for `*.lemhost.app` origins (app
  jars, IndexedDB, `localStorage`, workers, own tabs' storage) is unreachable: nothing serves
  those hosts, so sign-out cannot clear it (ADR-0003 §9.4 needs the origin served to load
  `/__bb/clear`). Clearing the browser's data for `lemhost.app` removes it. Unlike `u.lem.gg`,
  whose `lem.gg` the service keeps anyway, `lemhost.app` is held for this reason alone: **it stays
  registered**, so that nobody else can ever serve those origins and read what browsers kept for
  them.

### Afterwards: retiring a frames domain

Once the move has held (a renewal cycle), retire the old domain's records in its own zone, in this
order:

1. the `_acme-challenge.lemhost.app` CNAME and the `*.lemhost.app` A record (`DELETE` with the
   exact record sets `list-resource-record-sets` prints);
2. then the CAA, last: never while the CNAME stays (above).

Remove `/etc/lem/lem.env.before-move` and `.next` on the instance; the key's policy already no
longer names the old CNAME's target (`lemhost-app.acme.lem.gg`). **Keep the registration**, and
renew it: the domain serves nothing and is never used for anything again, because the old origins'
data is still in browsers.

## A self-hosted deployment

The same steps with your names: a second domain (`example-frames.net`), its records wherever its
DNS is, and `LEM_ORIGIN_ACME_CNAME` set to a name of the shape `<label>.acme.<zone>` in the zone
lego's DNS provider already writes (the dashboard's), used for nothing else, with the frames' CAA
in place as above. Without it, lego writes `_acme-challenge.<suffix>` itself, which works only when
your DNS provider's credentials can reach the frames' zone too. The bundle test
(`scripts/bundle-test.sh`) runs this layout, the rollback and the move again
(`deploy/test/README.md`).
