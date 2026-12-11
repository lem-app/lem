# Self-hosting Lem with the same bundle

A self-hoster runs exactly what the hosted service runs (ADR-0006 §8.1): the bundle in
[`deploy/`](../../deploy), the same images, the same scripts. Only `/etc/lem/lem.env`, the secrets
and your DNS differ. Everything in [`deploy.md`](deploy.md) applies; this page says what changes.
The read-only admin pages work the same way, with your own SSH user: [`admin-dashboard.md`](admin-dashboard.md).

## What you bring

- **Two Linux hosts** with public IPv4 addresses: one for the control plane (1 GB of RAM), one for
  the relay (512 MB). Ubuntu 24.04 if you want `deploy/host/provision.sh` to set them up; any
  distribution with Docker Engine and the compose plugin otherwise (do its steps by hand: Docker
  with `deploy/host/daemon.json`, the nftables table from `deploy/host/nftables.nft.template`, the
  units in `deploy/host/systemd/`, the directories of [`deploy.md`](deploy.md) "What runs where").
  Open inbound: CP TCP 80, 443; relay TCP 80, 443, UDP 3478, UDP 49160-49999 (and 9201 if you use
  an external TCP check). Running the relay on the control plane's host is not what this bundle
  does: coturn and nginx both want 443, and ADR-0006 §3.3 explains why a TURN compromise there
  becomes a control-plane compromise.
- **A domain** with three names: the dashboard (`app.example.org`), a dedicated suffix whose
  wildcard one level down holds the apps (`*.u.example.org`; never on the Public Suffix List), and
  the relay (`turn.example.org`). The dashboard's name is permanent once a machine enrolls.
- **DNS that lego can drive for DNS-01**: the wildcard needs it. Any provider `lego dnshelp` lists.
- **A sign-in provider**: Google, a GitHub App, or any OpenID Connect issuer with a confidential
  client (Keycloak, Authentik, Microsoft, ...). Its redirect URI is
  `https://app.example.org/auth/callback/<slug>`.

## What you change in `/etc/lem/lem.env`

Start from [`deploy/lem.env.example`](../../deploy/lem.env.example); the lines marked `SELF-HOST`:

| Variable | Set to |
|---|---|
| `LEM_ROLE` | `cp` on the control-plane host, `turn` on the relay host |
| `LEM_APP_HOST`, `LEM_ORIGIN_SUFFIX`, `LEM_TURN_HOST` | your three names. A suffix under the dashboard's domain (`u.example.org`) runs terminals and your own apps; sharing apps with other people needs a domain of its own ([`frame-domain.md`](frame-domain.md)) |
| `LEM_ORIGIN_ACME_CNAME` | empty, or with the suffix on a domain of its own, the name in your dashboard's zone that `_acme-challenge.<suffix>` is a CNAME to, shaped `<label>.acme.<zone>` and used for nothing else ([`frame-domain.md`](frame-domain.md)) |
| `LEM_ORIGIN_SUFFIX_OWNED` | `yes` only if `LEM_ORIGIN_SUFFIX` is your own entry in the public suffix list's private section; empty otherwise ([`frame-domain.md`](frame-domain.md)) |
| `LEM_ACME_EMAIL`, `LEM_ACME_SERVER` | your address; staging first, then `https://acme-v02.api.letsencrypt.org/directory`, and after that switch `sudo /opt/lem/deploy/bin/lem-renew --fresh` once (a plain renewal keeps the staging certificate, which is not due; a forced one sends it to production as the certificate to replace, which production refuses) |
| `LEM_MAINTENANCE_CALENDAR` | your weekly reboot window, in your time zone |
| `LEM_SIGNUP` | `allowlist` (you `allow` each person) or `open` (anyone your provider signs in) |
| `LEM_PROVIDERS` | any of `google`, `github`, `oidc`, in button order |
| `LEM_GOOGLE_CLIENT_ID` / `LEM_GITHUB_CLIENT_ID` | for those providers |
| `LEM_OIDC_SLUG`, `LEM_OIDC_ISSUER`, `LEM_OIDC_CLIENT_ID`, `LEM_OIDC_DISPLAY_NAME`, `LEM_OIDC_EMAIL_TRUSTED` | for `oidc`: the issuer URL exactly as its `iss`; trusted only if its `email_verified` is the provider's own check (never a single-tenant Entra issuer) |
| `LEM_ACME_DNS` | your DNS provider's lego code (`cloudflare`, `hetzner`, `ovh`, ...); `route53` with `LEM_AWS_HOSTED_ZONE_ID` if you use Route 53 |
| `LEM_TURN_PUBLIC_IP`, `LEM_TURN_PRIVATE_IP` | the relay's addresses, unless the host has AWS-style instance metadata (the same address twice when there is no NAT) |
| `LEM_TURN_TOTAL_QUOTA` | 16 × the relay handles you expect active at once, at least 96 (a person has two handles, their own machines' and what is shared with them, so up to 32 allocations; ADR-0015 §8.4: below 96 coturn starts with a warning, below 48 it is refused) and at most 840 |
| `LEM_TURN_DENIED_PEERS` | your own networks that the template's private ranges do not already cover |
| `LEM_PRIVATE_DROP` | your provider's private network, whose traffic between your hosts its firewall does not filter, or empty. **Never** your LAN, your router's range or Tailscale's 100.64.0.0/10: the host drops new connections from these ranges on its external interface, so LAN clients, NAT loopback through the router and Tailscale peers would lose the dashboard |
| `LEM_BYTE_STOP_GB` | your relay's monthly transfer allowance, or a cost you accept; the self-check stops coturn there |
| `LEM_ADMIN_DASHBOARD` | `on` for the read-only admin pages on a Unix socket, reached by `ssh -L` ([`admin-dashboard.md`](admin-dashboard.md)); `off` (the default) for none |
| `LEM_ADMIN_RELAY_BUDGET` | display only: your relay's `LEM_BYTE_STOP_GB` as `900GB`, the admin pages' relay budget line, or empty |
| `LEM_SHARING` | `on` to let users share a terminal with another Lem user (ADR-0010); `off` (the default). On needs `LEM_PLANS` `free` or `unlimited` and `LEM_ABUSE_CONTACT` set |
| `LEM_OWN_TABS` | `on` to let a terminal or app open in a browser tab of its own (ADR-0014); `off` (the default). It takes effect only with the frames on a domain of their own ([`frame-domain.md`](frame-domain.md)): under the dashboard's domain they stay off and `lem-render` warns. A guest's tab needs `LEM_SHARING=on` too |
| `LEM_PANES` | `on` to have the dashboard save workspaces in their new form, version 2 (ADR-0015): each user's saved workspace moves to it when they next open it; `off` (the default) keeps version 1. Turning it off again leaves those users' layouts unsaved until it is on again ([`upgrade.md`](upgrade.md), "Rolling back") |
| `LEM_PLANS` | no default: `free` for the hosted service's sharing limits, `unlimited` for none, or empty for no `plans` block (below) |
| `LEM_ABUSE_CONTACT` | your abuse mailbox, an email address that every refused abuse report names, or empty |
| `LEM_TURN_ALLOWANCE` | each user's relayed bytes per month (the hosted service's `7GB`), on both instances, or empty for no per-user limit. Set, the relay host also runs the relay meter and needs `LEM_CONTROL_IMAGE` and a CLI password, and the CP needs `LEM_TURN_REPORT_FROM` ([`deploy.md`](deploy.md), "The relay allowance") |
| `LEM_TURN_SHARED_ALLOWANCE` | each user's relayed bytes per month to what others shared with them, metered apart from their own machines' (ADR-0015 §8.4); empty for the same as `LEM_TURN_ALLOWANCE`. CP only, and only with `LEM_TURN_ALLOWANCE` set. To cut one user's relay, set both `relay=` and `relay_shared=` for them (`lem-admin entitle`) |

Sharing limits are `LEM_PLANS`, which has no default (publishing, ADR-0011, was withdrawn on
2026-12-08; its keys stay in the block and limit nothing). `free` gives every user the
hosted service's free plan (ADR-0011 §10.1) through `control.json`'s `plans` block; the hosted
deployment sets it. `unlimited` writes a block that limits nothing. Empty writes no block: nothing
is limited and `lem-control` logs a warning at every start. Any other value is refused. Relay is
`LEM_TURN_ALLOWANCE`'s either way. A deployment that turns sharing on (`LEM_SHARING=on`) must choose `free` or
`unlimited` and set `LEM_ABUSE_CONTACT`: the bundle and `lem-control` refuse sharing without them. The block, its
keys, and how to recover from one `lem-control` refuses are in [`deploy.md`](deploy.md), "Limits
and abuse reports".

Nothing else in the bundle names `lem.gg`: every name in nginx's template, `control.json`, coturn's
configuration and lego's is filled in from these variables, and a value that does not check out
stops the scripts before anything starts.

## Relay and STUN: what each is for, and what happens without them

A terminal or app is a peer-to-peer connection (WebRTC) between the browser and the machine. The
control plane hands both ends the servers in `control.json`'s `turn.urls`; the bundle renders three,
all at `LEM_TURN_HOST`, all coturn on the relay host:

- **STUN** (`stun:` on UDP 3478): each end asks it which public address it is seen from, and offers
  that address to the other end. A direct connection between two ends behind NAT needs it. One
  small packet each way per connection.
- **Relay** (`turn:` on UDP 3478, `turns:` on TCP 443): carries the encrypted bytes when no direct
  path exists (UDP blocked, a NAT that maps each destination apart, or Relay only). It costs
  transfer, bounded by `LEM_BYTE_STOP_GB`.

Without STUN neither end learns a public address. A connection then works only where the two ends
reach each other at their own addresses: on the same network (LAN, VPN), or a machine with a public
address and its UDP open. Anything else fails. Without the relay as well, nothing falls back.

**The bundle needs the relay host**, for STUN as much as for relay: `LEM_TURN_HOST` must resolve to
it, coturn must run there, and UDP 3478 must be open to it. When it does not answer, `lem-up` on the
control plane says so (`WARNING: STUN at …`), `lem-selfcheck` logs a notice (`NOTICE: STUN at …`,
`journalctl -t lem`) every 5 minutes until it answers, and the dashboard says "No network path to
this machine." for a connection that got no STUN or relay candidate on either side. Neither changes
`/healthz`, which stays the control plane's own health: the byte stop (`LEM_BYTE_STOP_GB`) stops
coturn on purpose, and takes STUN with it until the month ends.

**`lem-control` accepts a STUN-only list**, with no relay and no TURN secret, for example
`"turn": {"urls": ["stun:stun.example.org:3478"]}`, on any STUN server, yours or a public one (it
sees both ends' public addresses at every connection). Both ends get that URL; Relay only is
refused, and nothing falls back to a relay. The bundle does not render this yet: `lem-up` writes
`control.json` from `lem.env` at every start, so a hand edit does not last. A connection without a
path costs no relay; it simply fails.

## Secrets

As [`deploy.md`](deploy.md) "Secrets", with your provider's client secret in
`/etc/lem/secrets/control/<provider>-client-secret` (`oidc-client-secret` for `oidc`). For a DNS
provider other than Route 53, its credentials go in `/etc/lem/secrets/lego/lego.env` (mode 0600,
owner 64101), in lego's dotenv form, for example `CLOUDFLARE_DNS_API_TOKEN=...` (`lego dnshelp -c
<code>` lists the names); `lem-renew` passes it to lego (`--env-file`) when the file exists. Scope
that credential to the two `_acme-challenge` TXT records if your provider can.

## TLS: the terminator's OpenSSL, and P-384 certificates

ADR-0006 §4.2-§4.4 (amended 2026-12-03) has the why; what it asks of your setup:

- **The terminator.** The bundle's nginx image (`deploy/pins.env`) has OpenSSL 3.5.9, which the
  template's `ssl_ecdh_curve X25519MLKEM768/secp384r1/X25519:prime256v1` needs: OpenSSL 3.5 or later,
  for the post-quantum hybrid and for the `/` tuples. An older OpenSSL refuses the line and nginx does
  not start (measured with OpenSSL 3.0). LibreSSL and BoringSSL builds name and order groups their own
  way. If you run another nginx build or your own terminator, run `nginx -t` (or its equivalent)
  first, and keep the rest of §4.3's requirements. Fallbacks, and what each gives up:
  - `ssl_ecdh_curve X25519MLKEM768:secp384r1:X25519:prime256v1` (one colon list; OpenSSL 3.5 or
    later still, for the hybrid's name): the hybrid stays for clients that send its key share (every
    current browser and the engine), but P-384 is then a preference in name only: a classical client
    gets the group it sent a key share for, X25519 for most.
  - On an OpenSSL older than 3.5, `ssl_ecdh_curve secp384r1:X25519:prime256v1`, or no line at all:
    no hybrid, so no protection of recorded sessions against a future quantum computer, which is
    what this setting is for.
- **The certificates.** lego asks for P-384 keys (`LEGO_KEY_TYPE: EC384` in both compose files), so
  your ACME CA (`LEM_ACME_SERVER`) must issue P-384 leaves. Let's Encrypt does, and so does the
  bundle test's pebble. If yours does not, lego fails and `lem-renew` exits non-zero with nothing
  reloaded: set `EC256` in both compose files (a local change: keep it across bundle updates) and
  run `lem-renew` again. That gives up only the advisory's curve for the certificate key: certificate
  signatures stay classical either way, and the key exchange is unaffected.

## Backups

You have no Lightsail snapshots: run `sudo /opt/lem/deploy/bin/lem-backup /root/lem-$(date +%F).tar`
daily (a cron line or a timer of your own) and copy the file off the host with `/etc/lem`. It holds
no permit key: [`backup-restore.md`](backup-restore.md) restores it with
`lem-restore --from <file>`.

## On a host that is not fresh

`provision.sh` refuses, and changes nothing, rather than override what is there: a host account
holding uid 10001, 64101 or 64534 (the containers own their secrets with these: renumber that
account, or pick other uids in both compose files and `lem-common.sh`); Ubuntu's `docker.io`
(remove it for Docker's `docker-ce`); an `/etc/docker/daemon.json` that differs from
`deploy/host/daemon.json` (merge `live-restore`, `log-driver`, `log-opts` and `no-new-privileges`
into yours, or `LEM_FORCE_DAEMON_JSON=1` to replace it). On the relay host (`LEM_ROLE=turn`) it
sets two sysctls (`/etc/sysctl.d/60-lem-turn.conf`). `net.ipv4.ip_unprivileged_port_start = 443`:
any user of that host may then bind 443-1023, which is why the relay host should run nothing else
(ADR-0006 R1.3); `lem-up` refuses to start coturn if the value is above 443, and the self-check warns.
`net.ipv4.ip_local_reserved_ports` with the relay ports added to the host's own reservations: no
other socket is then given one. Do not
enable Ubuntu's own `nftables.service`: its `/etc/nftables.conf` flushes the whole ruleset, Docker's
rules and Lem's table included. Without Lem's table a relay reaches every listener on the relay
host, so on that host `lem-up` refuses to start coturn (and stops a running one), and the next
self-check (every 5 minutes) stops coturn and warns, until `sudo systemctl reload-or-restart
lem-nftables` loads it again; the next self-check then starts coturn ([`coturn.md`](coturn.md)).
An own reservation in another `sysctl.d` file that sorts after `60-lem-turn.conf`, or in
`/etc/sysctl.conf` (read last), replaces Lem's at boot, and nothing checks it: include the relay
range (49160-49999) in it. `provision.sh` merges its range with what the host reserves when it runs,
and keeps what it found then: a reservation you remove later stays in Lem's file until you remove it
there too.

## Alerting

The health checks and alarms of the hosted service are AWS resources. Without AWS you have none
unless you point your own monitor at `https://app.example.org/healthz` (503 on a warning or a failed
self-check) and at TCP 443 and 9201 on the relay host (9201 closes on a warning).

## Machines: pass `--cp`

Without `--cp`, `install.sh`, `lem install` and `lem enroll` enrol a machine to the hosted service,
`https://app.lem.gg` (they say so on one line before they do). Machines for your control plane
need it named:

```sh
curl -fsSL https://lem.gg/install.sh | sh -s -- --cp https://lem.example.org
lem enroll --cp https://lem.example.org
```

With your own CA add `--ca-file ca.pem`, which `lem install` accepts only together with `--cp`. A
machine already enrolled to your control plane stays there when `lem install` runs again without
`--cp` (an existing enrollment wins; a different `--cp` is refused). A fork whose default is its
own control plane changes the one constant `DefaultCPOrigin` in
`internal/engine/enroll/enroll.go`.

## What is not covered

- A port other than 443 for the dashboard (ADR-0006 R-7, the `selfhost` lane: not built).
- A LAN-only install with your own CA: lego needs a public ACME server. Put your own certificate
  and key in `/var/lib/lem/lego/certificates/cp.crt`, `cp.key` (0600, owner 64101) and `turn.crt`,
  `turn.key` (0600, owner 64534), skip `lem-renew`, and give the engines `LEM_CA_FILE`.
- "Upstream domains blocked" (P7's gate, ADR-0006 §8.2): the lab instance's measurement.
