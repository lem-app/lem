# Self-hosting Lem with the same bundle

A self-hoster runs what the hosted service runs: the bundle in [`deploy/`](../../deploy). Only
`/etc/lem/lem.env`, the secrets and your DNS differ. Everything in [`deploy.md`](deploy.md) applies,
the [admin pages](admin-dashboard.md) included; this page says what changes.

## What you bring

- **Two Linux hosts** with public IPv4 addresses and 1 GB of RAM each: one for the control plane, one
  for the relay. Ubuntu 24.04 if you want `deploy/host/provision.sh` to set them up; any
  distribution with Docker Engine and the compose plugin otherwise (do its steps by hand: Docker
  with `deploy/host/daemon.json`, the nftables table from `deploy/host/nftables.nft.template`, the
  units in `deploy/host/systemd/`, the directories `deploy/host/provision.sh` creates).
  Open inbound: CP TCP 80, 443; relay TCP 80, 443, UDP 3478, UDP 49160-49999 (and 9201 if you use
  an external TCP check). The relay cannot share the control plane's host: coturn and nginx both want
  443, and a TURN compromise there would become a control-plane compromise.
- **A domain** with three names: the dashboard (`app.example.org`), a dedicated suffix whose
  wildcard one level down holds the terminals and apps (`*.u.example.org`; not on the
  Public Suffix List), and the relay (`turn.example.org`). The dashboard's name is permanent once a
  machine enrolls. Sharing apps with other people needs the suffix on a domain of its own
  ([`frame-domain.md`](frame-domain.md)).
- **DNS that lego can drive for DNS-01**: the wildcard needs it. Any provider `lego dnshelp` lists.
- **A sign-in provider**: Google, a GitHub App, or any OpenID Connect issuer with a confidential
  client (Keycloak, Authentik, Microsoft, ...). Its redirect URI is
  `https://app.example.org/auth/callback/<slug>`.

## What you change in `/etc/lem/lem.env`

Start from [`deploy/lem.env.example`](../../deploy/lem.env.example) and change the lines marked
`SELF-HOST`. After switching `LEM_ACME_SERVER` from staging to production, run `sudo
/opt/lem/deploy/bin/lem-renew --fresh` once, as [`lightsail.md`](lightsail.md) step 8 does.

## Lock

`LEM_LOCK=on` offers [Lock](../lock.md) in the dashboard. It is off by default. Before you turn it on:

- **The passkeys belong to the dashboard's host name for good.** Under another name no passkey opens a
  machine, and Lock has to be turned off at each machine with `lem lock off`.
- **Serve nothing else on that host or on any name beneath it**, now or later. A page there could ask
  for a touch of the same passkeys. Where the frames' suffix is that host or beneath it, Lock stays
  off, and `lem-control` logs so at start.
- **Turning it off later** only stops offering Lock. Machines that are locked stay locked.

## Relay and STUN: what each is for, and what happens without them

A browser on the same network as a machine reaches the engine's own address directly. If that
machine's firewall drops unsolicited inbound UDP, such connections go through the relay instead,
so a setup without a relay needs inbound UDP to the engine's machine allowed from the local
network.

The relay host is also the only STUN server: without it nothing connects from outside a machine's own
network. `LEM_TURN_HOST` must resolve to it, coturn must run there, and UDP 3478 must be open to it.
When it does not answer, `lem-up` on the control plane says so (`WARNING: STUN at …`) and `lem-selfcheck` logs a notice (`NOTICE: STUN at …`,
`journalctl -t lem`) every 5 minutes until it answers. Neither changes `/healthz`: the byte stop
(`LEM_BYTE_STOP_GB`) stops coturn, and STUN with it, until the month ends.

**`lem-control` accepts a STUN-only list** (`"turn": {"urls": ["stun:stun.example.org:3478"]}`), but
the bundle does not render one: `lem-up` writes `control.json` from `lem.env` at every start, so a
hand edit does not last.

## Secrets

As [`deploy.md`](deploy.md) "Secrets", with your provider's client secret in
`/etc/lem/secrets/control/<provider>-client-secret` (`oidc-client-secret` for `oidc`). For a DNS
provider other than Route 53, its credentials go in `/etc/lem/secrets/lego/lego.env` (mode 0600,
owner 64101), in lego's dotenv form, for example `CLOUDFLARE_DNS_API_TOKEN=...` (`lego dnshelp -c
<code>` lists the names); `lem-renew` passes it to lego (`--env-file`) when the file exists. Scope
that credential to the two `_acme-challenge` TXT records if your provider can.

## TLS: the terminator's OpenSSL, and P-384 certificates

- **The terminator.** The template's `ssl_ecdh_curve X25519MLKEM768/secp384r1/X25519:prime256v1`
  needs OpenSSL 3.5 or later (the bundle's pinned nginx has it); an older OpenSSL refuses the line
  and nginx does not start. With another nginx build or terminator, run `nginx -t` (or its
  equivalent) first, and keep what [your own front end](#your-own-front-end) lists. Fallbacks, and
  what each gives up:
  - `ssl_ecdh_curve X25519MLKEM768:secp384r1:X25519:prime256v1` (one colon list; OpenSSL 3.5 or
    later still, for the hybrid's name): the hybrid stays for clients that send its key share (every
    current browser and the engine), but P-384 is then a preference in name only: a classical client
    gets the group it sent a key share for, X25519 for most.
  - On an OpenSSL older than 3.5, `ssl_ecdh_curve secp384r1:X25519:prime256v1`, or no line at all:
    no hybrid, so no protection of recorded sessions against a future quantum computer.
- **The certificates.** lego asks for P-384 keys (`LEGO_KEY_TYPE: EC384` in both compose files), so
  your ACME CA (`LEM_ACME_SERVER`) must issue P-384 leaves; Let's Encrypt does. If yours does not,
  set `EC256` in both compose files (a local change: keep it across bundle updates) and run
  `lem-renew` again. The key exchange is unaffected.

## Your own front end

The bundle's nginx (`deploy/nginx/`) is the reference. A front end of your own, in place of it or
in front of it, must:

- pass the whole `Host` header, port included (`proxy_set_header Host $http_host;`): the control
  plane matches all of it;
- overwrite `X-Real-IP` with the peer's address and pass no `X-Forwarded-For`;
- pass `Origin`, `Referer`, `Sec-Fetch-*`, `Service-Worker` and the dashboard's `Cookie` unchanged,
  and add no `Origin`;
- strip `Cookie` on the app hosts (`*.<suffix>`): `proxy_set_header Cookie "";`;
- accept 1 MB of request headers, over HTTP/1.1 and HTTP/2: `large_client_header_buffers 2 1m;`
  (an app can set large cookies on the shared domain; `lem-control` itself accepts 1 MB);
- upgrade WebSockets (`/v1/signaling`, `/v1/engine/control`) with a read timeout well over 90 s;
- add only HSTS to responses, and log no query strings. For the app hosts log no path either: access
  lines without the request, and no error lines, which hold all of it.

Anything that terminates TLS in front of the control plane can act as it: see the
[security model](../../SECURITY.md#the-control-plane).

## Macs and a private CA

A Mac's engine checks the control plane's certificate with macOS's own trust rules. With a private
CA, the server certificate must be valid for 825 days or fewer, carry the `serverAuth` extended key
usage and name the host in a subject alternative name, or the engine does not connect. The relay's
`turns:` connection trusts only the macOS keychain, not `--ca-file`, so on each Mac also run:

```sh
security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db ca.pem
```

## Backups

You have no Lightsail snapshots: run `sudo /opt/lem/deploy/bin/lem-backup /root/lem-$(date +%F).tar`
daily (a cron line or a timer of your own) and copy the file off the host with `/etc/lem`. It holds
no permit key: [`backup-restore.md`](backup-restore.md) restores it with
`lem-restore --from <file>`.

## On a host that is not fresh

`provision.sh` refuses, changes nothing and says what to do, rather than override what is there
(an account holding uid 10001, 64101 or 64534, Ubuntu's `docker.io`, an `/etc/docker/daemon.json`
of your own). Decisions it leaves to you on the relay host:

- It sets `net.ipv4.ip_unprivileged_port_start = 443` (`/etc/sysctl.d/60-lem-turn.conf`): any user
  of that host may then bind 443-1023, so the relay host should run nothing else.
- Do not enable Ubuntu's own `nftables.service`: its `/etc/nftables.conf` flushes the whole
  ruleset, Lem's table included, and without that table coturn is stopped
  ([`coturn.md`](coturn.md)) until `sudo systemctl reload-or-restart lem-nftables` loads it again.
- A port reservation of your own in a `sysctl.d` file that sorts after `60-lem-turn.conf`, or in
  `/etc/sysctl.conf`, replaces Lem's at boot, and nothing checks it: include the relay range
  (49160-49999) in it.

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

**A machine you removed in the dashboard** is connected again by the same install line, in a terminal.
It asks first, and on a yes it ends the terminals still open in Lem there, renames the old state
directory to `lem.purged-<time>` beside it (with the old key; delete it when you are sure) and enrolls
the machine as a new one, with a new key and a new approval. Without `--cp` it goes to the control
plane it was enrolled to before; a different `--cp` is accepted here.

## What is not covered

- A port other than 443 for the dashboard.
- A LAN-only install with your own CA: lego needs a public ACME server. Put your own certificate
  and key in `/var/lib/lem/lego/certificates/cp.crt`, `cp.key` (0600, owner 64101) and `turn.crt`,
  `turn.key` (0600, owner 64534), skip `lem-renew`, and give the engines `LEM_CA_FILE`.
- A deployment with every upstream name (`lem.gg`, `bitba.ng`, `cdn.jsdelivr.net`, `github.com`,
  `ghcr.io`) blocked at run time: not measured.
