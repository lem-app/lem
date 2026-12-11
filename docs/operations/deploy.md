# Running Lem: the deployment bundle and its runbook

The bundle in [`deploy/`](../../deploy) runs the hosted service on two small instances (ADR-0006
§3) and is the same bundle a self-hoster runs ([`self-host.md`](self-host.md)). This page is the
operator's runbook: what is where, provisioning, the first start, everyday operations, and what to
do when an alarm mails. Its companions:

- [`lightsail.md`](lightsail.md): every AWS resource, and the commands that create it;
- [`backup-restore.md`](backup-restore.md): snapshots, the restore and the drill (ADR-0006 §9.1);
- [`upgrade.md`](upgrade.md): upgrades, rollback, the monthly image bumps;
- [`coturn.md`](coturn.md): what the relay's settings mean, and their measurements;
- [`admin-dashboard.md`](admin-dashboard.md): the read-only admin pages, through an SSH forward (ADR-0012).

## What runs where

| Instance | Container | Image | User | Network | Reads |
|---|---|---|---|---|---|
| CP | `nginx` | `NGINX_IMAGE` (pins.env) | 64101 | `public` (80, 443 published; no outbound NAT), `edge` | `deploy/nginx`, lego's certificates |
| CP | `control` | `LEM_CONTROL_IMAGE` (lem.env) | 10001 | `edge` (internal), `outbound` | `/etc/lem/control/control.json`, `/etc/lem/secrets/control/*`, `/var/lib/lem/control`; makes `/var/lib/lem/admin/admin.sock` and `admin.token` with the admin dashboard on |
| CP | `lego` (run by the timer) | `LEGO_IMAGE` | 64101 | `acme` | `/etc/lem/secrets/lego/aws-credentials`, `/var/lib/lem/lego` |
| CP | `admin` (on demand) | `LEM_CONTROL_IMAGE` | 10001 | none | as `control` |
| TURN | `coturn` | `COTURN_IMAGE` | 64534 | host (UDP 3478, TCP 443, UDP 49160-49999) | `deploy/turn`, `deploy/coturn`, `/etc/lem/secrets/turn/turn-secret`, lego's certificates |
| TURN | `meter` (with `LEM_TURN_ALLOWANCE`) | `LEM_CONTROL_IMAGE` (lem.env) | 64534 | host (no listener; coturn's CLI on 127.0.0.1:5766, HTTPS out to the CP) | `/var/log/lem-coturn` (read-only), `/var/lib/lem/meter`, `/etc/lem/secrets/turn/turn-meter-key` and `turn-cli-password` (never the TURN secret) |
| TURN | `warn` | `NGINX_IMAGE` | 64101 | `public` (9201 published) | `deploy/nginx` |
| TURN | `lego` (run by the timer) | `LEGO_IMAGE` | 64534 | `acme` (80 published while it runs) | `/var/lib/lem/lego` |

Every container: read-only root, every capability dropped, `no-new-privileges`, a memory and a
process limit, `json-file` logs rotated at 20 MB × 10, restarted unless stopped. One exception:
coturn keeps `NET_BIND_SERVICE` (its image's `turnserver` carries it as a file capability and the
kernel will not execute it otherwise; it binds 443 with it); `NET_RAW` and every other capability
are dropped. nginx binds 80 and 443 as uid 64101 because its own network namespace's
`ip_unprivileged_port_start` is 80. No host networking but coturn's, no Docker socket in any
container, no secret in a compose file or an image. lem-control listens on 8082 inside its own
network namespace, reachable only from nginx over `edge`. The uids are dedicated (10001, 64101,
64534): `provision.sh` refuses a host with an account holding one of them, so no host process owns
a secret by accident.

On the host: the bundle at `/opt/lem` (a `git archive` of the release tag), configuration in
`/etc/lem` (root's), data in `/var/lib/lem`. Docker runs with `live-restore`; the host's nftables
table `inet lem_host` drops new inbound connections from the provider's private network
(`LEM_PRIVATE_DROP`, Lightsail us-west-2: 172.26.0.0/16) on the external interface, any
container's traffic to the instance metadata service, and coturn's (uid 64534, host networking).

| Host path | Mode, owner | What |
|---|---|---|
| `/etc/lem/lem.env` | 0600 root | the variables file ([`deploy/lem.env.example`](../../deploy/lem.env.example)) |
| `/etc/lem/enabled/` | 0755 root | the restore gate: absent while a restore runs ([`backup-restore.md`](backup-restore.md)) |
| `/etc/lem/instance-id` | 0644 root | the instance the gate was last opened on; a different one at boot closes it |
| `/etc/lem/control/control.json` | 0644 root | rendered by `lem-up` from `deploy/control/control.json.template`; no secret in it |
| `/etc/lem/secrets/control/` | 0700 10001 | `turn-secret`, `google-client-secret`, `github-client-secret` (each 0600 10001) |
| `/etc/lem/secrets/lego/` | 0700 64101 | `aws-credentials` (0600 64101) |
| `/etc/lem/secrets/turn/` | 0700 64534 | `turn-secret` (0600 64534), TURN instance; with a relay allowance also `turn-cli-password` and `turn-meter-key` (each 0600 64534) |
| `/var/log/lem-coturn/` | 0750 64534 | TURN with a relay allowance: coturn's `turn.log` and the previous `turn.log.1`, which the meter reads; rotated weekly and whenever `turn.log` passes 200 MB (`LEM_COTURN_LOG_MAX_MB`), so at most about 400 MB |
| `/var/lib/lem/meter/` | 0700 64534 | TURN with a relay allowance: the meter's `state.json` and `status` |
| `/var/lib/lem/control/` | 0700 10001 | `control.db` (+ `-wal`, `-shm`), `permit-signing.key` (0600, made at the first start) |
| `/var/lib/lem/lego/` | 0700 64101 (CP) or 64534 (TURN) | the ACME account key, `certificates/cp.*` or `turn.*` |
| `/var/lib/lem/selfcheck/` | 0700 root | the self-check's state: this month's byte count, the byte stop's marker |
| `/var/lib/lem/admin/` | 2750 10001, group `lem-admin` (off: 0700 root) | CP: the admin dashboard's socket `admin.sock` (0660) and access token `admin.token` (0640), both made by lem-control at each start when `LEM_ADMIN_DASHBOARD=on`; the directory made by provisioning and set by `lem-up` (on disk, not `/run`: Docker restarts lem-control after a reboot before `lem-up` runs) ([`admin-dashboard.md`](admin-dashboard.md)) |

The host scripts, all in `deploy/bin/` and all reading `/etc/lem/lem.env` first (they refuse a
value that does not check out):

| Script | When | What |
|---|---|---|
| `lem-up` | boot (`lem-stack.service`), and after any change to lem.env or the bundle | renders `control.json`, sets `/var/lib/lem/admin` (and makes the `lem-admin` group, with the admin dashboard on), starts the stack; TURN: reads the addresses from the instance metadata |
| `lem-renew` | twice a day (`lem-renew.timer`), and by hand | lego; reloads nginx (SIGHUP) or coturn (SIGUSR2) only if the certificate changed |
| `lem-gate-boot` | every boot, before Docker (`lem-gate.service`) | closes the restore gate on a new instance id; by hand, `--same-instance` reopens a gate closed on its own instance (the metadata service must name the recorded id: [`backup-restore.md`](backup-restore.md)) |
| `lem-selfcheck` | every 5 min (`lem-selfcheck.timer`) | warnings to the health checks; CP: a notice in the journal, never a warning, when the relay's STUN does not answer from this host (`lem-control stun-probe`); TURN: the firewall stop (coturn stopped while the loaded rules for it are neither the template's nor the installed ones: [`coturn.md`](coturn.md)) and the byte stop, enforced before the metadata is asked; with a relay allowance, the meter's status and coturn's log size |
| `lem-signal-failure` | when the self-check fails (`OnFailure=`) | raises the warning signal (503, or the listener closed), so a dead self-check pages |
| `lem-maintenance` | weekly window (`lem-maintenance.timer`) | reboots if, and only if, an update asked for it; TURN with a relay allowance: rotates coturn's log first |
| `lem-admin` | by hand, CP | `lem-control admin …` (allowlist, limits, abuse reports, restore steps) |
| `lem-backup`, `lem-restore` | by hand, CP | [`backup-restore.md`](backup-restore.md) |
| `lem-acme-account` | once per ACME server | registers the account; `--print` the CAA values, `--route53-batch` the change batch |
| `lem-render` | by `lem-up`; `iam-policy` by hand | the rendered `control.json` and IAM policy |
| `lem-build-image` | on the workstation | `--release DIR`: the lem-control image from the signed release, verified; without it, the source-built fallback ([`upgrade.md`](upgrade.md)) |

## Secrets

Every secret is a file, mode 0600, owned by the uid of the one container that reads it, and reaches
the host over SSH, never through a launch script, a compose file, an image, the environment or the
repository. Make each one on your workstation and pipe it straight into place, except the relay
allowance's two, which only the TURN instance reads: make those on that instance, so they never
leave it:

| Secret | Where | Make it | Rotation |
|---|---|---|---|
| TURN shared secret | CP `/etc/lem/secrets/control/turn-secret` (10001) **and** TURN `/etc/lem/secrets/turn/turn-secret` (64534): the same value | `openssl rand -base64 48 \| tr -d '\n'` | below, "Rotating the TURN secret" |
| Google OAuth client secret | CP `/etc/lem/secrets/control/google-client-secret` (10001) | Google Cloud console, the OAuth client of `LEM_GOOGLE_CLIENT_ID` | add a second secret, switch, restart `control`, delete the old |
| GitHub App client secret | CP `/etc/lem/secrets/control/github-client-secret` (10001) | GitHub App settings, "Generate a new client secret" | as Google's |
| coturn CLI password (relay allowance only) | TURN `/etc/lem/secrets/turn/turn-cli-password` (64534): read by coturn's entrypoint and the meter only | on the TURN instance itself (step 1 of "The relay allowance"): `openssl rand -base64 32 \| tr '+/' '-_' \| tr -d '=\n'` (base64url, 43 characters) | with the TURN secret: install the new file, then restart **both** `coturn` and `meter` (one without the other leaves the meter unable to end sessions; its status then warns) |
| Relay meter report key (relay allowance only) | TURN `/etc/lem/secrets/turn/turn-meter-key` (64534): K_m in hex, derived from the TURN secret; the meter holds this, never the secret | on the TURN instance, from its own `turn-secret` (step 3 of "The relay allowance"): `lem-control relay-meter-key` | with the TURN secret: derive it again, install it, restart `meter` |
| Route 53 key (lego) | CP `/etc/lem/secrets/lego/aws-credentials` (64101), `[default]` profile | [`lightsail.md`](lightsail.md) step 6 | every 90 days |
| Permit-signing key | CP `/var/lib/lem/control/permit-signing.key` | made by lem-control at its first start | only on withdrawal: `lem-admin new-permit-key` with the server stopped (ADR-0002 L21) |
| ACME account keys | `/var/lib/lem/lego/accounts/` | made by lego; copied off the host, `age`-encrypted to the owner's key, right after registration ([`lightsail.md`](lightsail.md) step 8): a rebuilt TURN instance needs them back, or CAA refuses it | rarely; update CAA to match |

```sh
# for example, the TURN secret, the same value to both hosts, never on disk here:
s=$(openssl rand -base64 48 | tr -d '\n')
printf %s "$s" | ssh ubuntu@CP_IP   'sudo install -m 0600 -o 10001 -g 10001 /dev/stdin /etc/lem/secrets/control/turn-secret'
printf %s "$s" | ssh ubuntu@TURN_IP 'sudo install -m 0600 -o 64534 -g 64534 /dev/stdin /etc/lem/secrets/turn/turn-secret'
unset s
```

## Provisioning (once per instance)

1. Copy the bundle of the release tag and its variables file:

   ```sh
   git archive --format=tar --prefix=lem/ v0.1.0 | ssh ubuntu@HOST 'sudo tar -C /opt -xf -'
   ssh ubuntu@HOST 'sudo install -d -m 0755 /etc/lem && sudo install -m 0600 /opt/lem/deploy/lem.env.example /etc/lem/lem.env'
   ssh -t ubuntu@HOST sudoedit /etc/lem/lem.env
   ```

   `LEM_ROLE=cp` on the CP instance, `turn` on the TURN instance. The hosted values are the
   example's, except three: `LEM_BYTE_STOP_GB=1800` on the TURN instance (`lem-turn-2` is a
   `micro_3_0`, 2 TB of transfer a month; the example's 900 is for a 1 TB instance), and
   `LEM_TURN_ALLOWANCE=7GB` (both) with `LEM_TURN_REPORT_FROM` (CP), set as "The relay allowance"
   below says, once the instances run. Fill in `LEM_ACME_EMAIL`, the two client ids,
   `LEM_AWS_HOSTED_ZONE_ID` and `LEM_CP_PUBLIC_IP` (CP), leave `LEM_CONTROL_IMAGE` for later and
   `LEM_TURN_PUBLIC_IP`/`LEM_TURN_PRIVATE_IP` empty (TURN: they come from the instance metadata).
   `LEM_PRIVATE_DROP=172.26.0.0/16` is Lightsail us-west-2's private network.

2. `ssh ubuntu@HOST sudo /opt/lem/deploy/host/provision.sh`. It refuses, and changes nothing,
   if a host account holds uid 10001, 64101 or 64534, if Ubuntu's `docker.io` is installed, or if
   an `/etc/docker/daemon.json` exists that differs from the bundle's (merge its four settings by
   hand, or `LEM_FORCE_DAEMON_JSON=1`). Otherwise it installs Docker from Docker's repository (key
   fingerprint checked), writes `daemon.json`, configures unattended upgrades without reboots,
   stops and masks `fwupd` and `multipathd` and purges `update-notifier-common` (each ran the
   first, swapless 512 MB TURN instance out of memory, or could; never fails on their absence),
   installs the nftables table (never through Ubuntu's `nftables.service`, whose
   `/etc/nftables.conf` flushes the whole ruleset, Docker's included: do not enable it), makes the
   directories (above), records this instance's id and opens the restore gate (first run only),
   and installs and enables the units. It changes one host sysctl, on the TURN instance only:
   `net.ipv4.ip_unprivileged_port_start = 443` (`/etc/sysctl.d/60-lem-turn.conf`, applied at
   once), so that coturn binds 443 with no capability in effect (ADR-0006 R1.3); the CP gets none.
   It starts no Lem container. Run
   it again at any time; it changes only what differs, and ends with the list of what is still
   missing.
3. Copy the secrets in (above), and on the CP instance load the image
   ([`upgrade.md`](upgrade.md) "Getting an image onto the instance") and set `LEM_CONTROL_IMAGE`.
4. Certificates: [`lightsail.md`](lightsail.md) steps 7 and 8 (CAA first, staging, then
   production: after switching `LEM_ACME_SERVER` to production, `lem-renew --fresh`, never
   `--renew-force`, which hands production the staging certificate to replace and is refused).

No swap file: the ADR asks for none, and each container's memory limit (CP 192 + 512 MB with
lego's 256 only while it runs; TURN 256 + 32 MB, plus the meter's 64 MB with a relay allowance and
lego's 192 while it runs) keeps the hosts inside their 1 GB each. (The TURN instance was 512 MB
until 2026-12-01: too small once apt's jobs ran, [`lightsail.md`](lightsail.md).)

## First start, before DNS is published (ADR-0006 §10 steps 6-7)

On the CP instance:

```sh
sudo /opt/lem/deploy/bin/lem-admin allow google owner@example.org    # the owner, before anyone signs in
sudo /opt/lem/deploy/bin/lem-up
sudo /opt/lem/deploy/bin/lem-admin list                              # one entry, not yet bound
```

**What `systemctl` shows.** `lem-stack.service` is `Type=oneshot` with `RemainAfterExit=yes`;
`provision.sh` enables it for the next boot but does not start it. After a hand-run `lem-up`,
`systemctl is-active lem-stack` says `inactive` while the containers run: expected. After a boot it
says `active` (it ran `lem-up` once and exited, `active (exited)` in `systemctl status`), or
`failed` if that `lem-up` failed (`journalctl -b -u lem-stack`). It is no health check: the
containers (`sudo docker ps`) and `/healthz` are. Once it is active, `systemctl start lem-stack` does
nothing, so after any change run `lem-up` itself (or `systemctl restart lem-stack`). The first
reboot of each instance has not been observed yet; check this then.

On both instances: `getent passwd 10001 64101 64534` prints nothing (provision.sh checked it). On the TURN instance: `sudo /opt/lem/deploy/bin/lem-up`, then `sudo ss -ulpn` and `sudo ss -tlpn`:
only coturn's sockets on 3478, 443 and the relay range, sshd, and Docker's 9201 (ADR-0006 S10).
coturn always allows its own address as a peer (§4.4 as amended 2026-12-10), so the host firewall's
output rules are what keep relay clients off these listeners: `sudo nft list chain inet lem_host
output` shows the 169.254.169.254 rule and four `fib daddr type local` rules for uid 64534 (without
them `lem-up` does not start coturn and the self-check warns, and stops coturn unless the rules
loaded are the installed ones: [`coturn.md`](coturn.md)), `sudo /opt/lem/deploy/bin/lem-selfcheck
status` says `host firewall: ok`, and `sysctl
net.ipv4.ip_local_reserved_ports` shows the relay range, 49160-49999. Also on the TURN instance:

```sh
sysctl net.ipv4.ip_unprivileged_port_start            # 443 (provision.sh; lem-up refuses above it, the self-check warns)
sudo grep -E '^(NoNewPrivs|CapEff|CapBnd)' /proc/$(pgrep -x turnserver)/status
#   NoNewPrivs 1, CapEff 0000000000000000, CapBnd 0000000000000400 (NET_BIND_SERVICE, only so it can exec)
sudo ss -xlp | grep -F ' @'                           # abstract UNIX sockets
```

coturn shares the host's network namespace, and abstract UNIX sockets belong to it, so coturn can
reach every one listed. None may be a service that trusts a peer by its uid (root): Docker's and
containerd's sockets are paths, not abstract. Write down what the last command prints, and look at
anything new after an upgrade.

From the workstation, still without the `app` and `*.u` A records, through `curl --resolve` and a
hosts-file entry (`CP_IP app.lem.gg` and `CP_IP aaaaaaaaaaaaaaaaaaaaa.u.lem.gg`):

```sh
r="--resolve app.lem.gg:443:$CP_IP --resolve aaaaaaaaaaaaaaaaaaaaa.u.lem.gg:443:$CP_IP"
curl -sS $r https://app.lem.gg/healthz                                   # ok
curl -sSI $r https://app.lem.gg/ | grep -i -e strict-transport -e content-security -e x-frame
#   Strict-Transport-Security: max-age=31536000, a Content-Security-Policy, no X-Frame-Options
curl -sSI $r https://aaaaaaaaaaaaaaaaaaaaa.u.lem.gg/ | grep -i strict-transport
curl -sS -o /dev/null -w '%{http_code}\n' $r -H 'Origin: https://evil.example' -X POST https://app.lem.gg/auth/logout   # 403
curl -sS -o /dev/null -w '%{http_code}\n' $r --http2 -H "Cookie: x=$(head -c 700000 /dev/zero | tr '\0' a)" https://app.lem.gg/v1/me   # 401, not 400/494 (O-20)
curl -sS -o /dev/null -w '%{http_code}\n' $r --http1.1 -H "Cookie: x=$(head -c 700000 /dev/zero | tr '\0' a)" https://app.lem.gg/v1/me # 401
openssl s_client -connect "$CP_IP:443" -servername nothing.lem.gg </dev/null 2>&1 | grep -c 'BEGIN CERTIFICATE'   # 0
```

**The §7.2 check** (with `LEM_SIGNUP=allowlist`; the hosted service now runs `open`, a public
alpha, where any account is admitted and this check does not apply). In a browser with the hosts
entry, sign in at `https://app.lem.gg` with an account that is *not* allowed (a second Google
account). It must end on "No access yet", and on the CP instance `sudo
/opt/lem/deploy/bin/lem-admin list` must show no new user (a refused sign-in writes no row; the
"users no entry admits" section stays absent), while the log shows the refused `(iss, sub)`: `sudo
docker logs lem-cp-control-1 2>&1 | grep -i refused`. Then sign in as the owner: admitted, and
`lem-admin list` shows the entry bound to the owner's subject.

Then the relay: run [`coturn.md`](coturn.md)'s checks against `turn.lem.gg`. When all of this
holds, publish the `app` and `*.u` records ([`lightsail.md`](lightsail.md) step 9), then create the
health checks and alarms (steps 10-11).

## Everyday operations

**Allowing someone.** `sudo /opt/lem/deploy/bin/lem-admin allow google them@example.org` (or
`github`); a refused sign-in's exact form is in the log, `lem-admin allow <provider> <issuer>
<subject>`. **Removing someone**: `lem-admin disallow <provider> <email>`: their sessions are revoked
within a minute and their connections end within about two (ADR-0006 §15 R2.5). `lem-admin list`
shows everything.

**Logs.** `sudo docker logs lem-cp-control-1`, `lem-cp-nginx-1` (JSON lines, no query strings),
`lem-turn-coturn-1`; the host scripts log to the journal under the tag `lem`:
`journalctl -t lem --since today`. Retention: 20 MB × 10 files per container, about 14 days at the
alpha's volume (ADR-0006 §9.3: `json-file` rotates by size only).

**Restarts.** `sudo docker compose -p lem-cp restart control` (or run `lem-up` after a change): every
open tab reconnects once, without a click, if it is over within a lease (ADR-0006 §9.2). Never
`docker compose down` on the CP instance: there is no need, and `up` alone recreates what changed.

### The relay allowance (ADR-0006 Appendix C)

With `LEM_TURN_ALLOWANCE` set (the hosted service: **`7GB`**, on **both** instances; `lem.env.example`
leaves it empty, for self-hosters), each user may
relay that many bytes per UTC month: the user's own data, each byte the relay delivers counted
once, whether one end or both are relayed (a relayed 1 GB download counts about 1 GB). UDP that
strangers send at the relay ports is charged to no one. The TURN
instance runs the relay meter (`meter`, the lem-control image, `lem-control relay-meter`) beside
coturn: it reads coturn's log, reports each user's bytes to the CP every 10 s over HTTPS
(`/v1/relay/report`, signed with K_m, a key derived from the TURN secret, passed by nginx from
`LEM_TURN_REPORT_FROM` only), and ends a user's relayed sessions over coturn's CLI once the CP says
the user is over. Over the allowance a user's connections are direct only; the dashboard says
"Direct only: relay allowance for your machines used up" and when it resets. Usage: the
dashboard's sidebar and Settings & security show each allowance, "Your machines: 3.2 of 7 GB".

**Two allowances per user (ADR-0015 §8.4).** A user's connections to what others shared with them
(a guest's terminal or app) are metered apart, under a second relay handle and a second
allowance, `LEM_TURN_SHARED_ALLOWANCE` (CP only; empty, the hosted service's choice, is the same
size as `LEM_TURN_ALLOWANCE`). The control plane picks the allowance from the connection's
authorisation, never from the client. A shared app that harvests its guest's TURN credentials can
spend only the guest's shared allowance and quota: the guest's own machines still relay. Used up,
the shared allowance makes connections through shares direct only ("relay allowance for what is
shared with you used up"); the other is unaffected, and the reverse. Each is a user override:
`relay=` for their own machines, `relay_shared=` for what is shared with them. **To restrict a
user, set both**: `relay=0` alone leaves them relaying through anything a second account shares
with them, at the shared allowance. (The update that brought the two pools copied every `relay`
override there was to `relay_shared`, the note starting "migration 18, from relay:".) A person
holds up to 2 × `user-quota` allocations, so `total-quota` should be at least 96 (the shipped 160
is); coturn's entrypoint logs a warning at every start below 96, and still refuses below 48.

The shared allowance's default, the own one's size, gives an account a second allowance once
anyone shares with it: two accounts sharing with each other relay 4 × the allowance a month, not
2 ×. Set `LEM_TURN_SHARED_ALLOWANCE` smaller (`2GB`, say) to bound that; the admin Relay page's
projection sums both pools.

**Restart coturn once after the CP update that brings the two pools** (`sudo docker compose -p
lem-turn restart coturn` on the TURN instance, after the CP is up). coturn checks a credential
only at a session's first allocation and keeps an allocation for as long as it is refreshed, so an
allocation made before the update under a guest's one handle, which is now their own machines'
handle, keeps holding that quota and is charged to their own allowance until it ends. A shared app
that harvested a guest's credentials before the update could keep such allocations alive
indefinitely. The restart drops every allocation; connections reconnect and get credentials under
the right handle.

**Fail closed.** The CP refuses relay to everyone (connections go direct only; "relay is
unavailable right now") when no report has arrived for 60 s, or when over 50 MB of relayed usage
the meter could not attribute (a session whose allocation it did not see) was reported in 5
minutes; its log says why at Warn (`relay: fail closed`). The meter ends every relayed session once
its reports have gone unacknowledged for 60 s. Both clear by themselves.

**Alerts, not refusals.** Five or more relay-only credentials minted in 5 minutes with no
allocation reported is only an alert (`relay: alert` at Warn): a meter blind to allocations and a
user whose relay-only connections never reach the offer look alike, and one user must not be able
to turn relay off for everyone. The TURN self-check warns (the warning listener closes:
`lem-turn-warning`) while the meter's status is not `ok`: that alert, a CP that fails closed, a
coturn CLI that refuses the meter (a rotated password not loaded by both `coturn` and `meter`),
coturn's log file missing, or a status file over 2 minutes old (the meter is down).

**Keep the TURN instance on IPv4 only** for the CP: nginx passes reports from
`LEM_TURN_REPORT_FROM`, a single IPv4 address. If either instance gets an AAAA record or an IPv6
route, the meter may reach the CP over IPv6, every report is refused with 403, and after 60 s relay
is off for everyone.

**Turning it on** (both instances, back to back: from about 20 s after step 2's restart of
`control` until step 3's meter reports, the CP fails closed, so new connections are direct only;
coturn's restart in step 3 makes every relayed tab reconnect once). When it comes with a new
release (the first time, v0.1.3 on 2026-12-01), upgrade the CP first as [`upgrade.md`](upgrade.md)
says (the snapshot, the image, the bundle, `lem-up`, its checks) with `LEM_TURN_ALLOWANCE` still
empty, load the same image on the TURN instance then too, and only then turn it on: a failure is
then either the release's or the allowance's, never both. A `lem.env` made from an older
`lem.env.example` has no `LEM_TURN_ALLOWANCE` or `LEM_TURN_REPORT_FROM` line: add them (keep a copy
first, `sudo cp -p /etc/lem/lem.env /etc/lem/lem.env.pre-<version>`).

1. Make the CLI password on the TURN instance itself, the only host that reads it (it is never
   printed, and never leaves the host):

   ```sh
   ssh ubuntu@TURN_IP 'set -e; test ! -e /etc/lem/secrets/turn/turn-cli-password
     openssl rand -base64 32 | tr "+/" "-_" | tr -d "=\n" |
       sudo install -m 0600 -o 64534 -g 64534 /dev/stdin /etc/lem/secrets/turn/turn-cli-password'
   ```

   Then check that the TURN instance's outbound address is its static IP, the one nginx will
   allow: on the TURN instance, `curl -4 -sS https://checkip.amazonaws.com` must print the value
   you will set as `LEM_TURN_REPORT_FROM`.

2. CP instance: in `/etc/lem/lem.env` set `LEM_TURN_ALLOWANCE=7GB` and `LEM_TURN_REPORT_FROM=` the
   TURN instance's static IPv4; update the bundle to the release, then `sudo
   /opt/lem/deploy/bin/lem-up` (it renders `control.json` with the allowance and `ttl: 1m`,
   restarts `control`, and recreates `nginx` with the report path). Check:

   ```sh
   curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://app.lem.gg/v1/relay/report   # 403: not from the TURN address
   sudo grep -E '"(ttl|allowance)"' /etc/lem/control/control.json                       # "1m", "7GB"
   sudo docker logs --since 2m lem-cp-control-1 2>&1 | grep 'relay: fail closed'         # expected until step 3
   ```

   (`lem-up` prints `lem-cp-control-1 Restarting`: it restarts `control` to read the new
   `control.json`. lem-control, and so the meter, log to stderr: hence `2>&1` before every
   `grep` of their `docker logs`.)

3. TURN instance: load the same lem-control image as the CP's (`docker load`, the tar's SHA-256
   checked as in [`upgrade.md`](upgrade.md)); in `/etc/lem/lem.env` set `LEM_CONTROL_IMAGE=` to the
   id `docker load` printed **on this instance**, and `LEM_TURN_ALLOWANCE=7GB`. Derive the meter's
   report key from this instance's own TURN secret file (the secret never leaves the host, and is
   never on a command line):

   ```sh
   img=$(sudo sed -n 's/^LEM_CONTROL_IMAGE=//p' /etc/lem/lem.env)
   sudo cat /etc/lem/secrets/turn/turn-secret |
     sudo docker run --rm -i --network none "$img" lem-control relay-meter-key |
     sudo install -m 0600 -o 64534 -g 64534 /dev/stdin /etc/lem/secrets/turn/turn-meter-key
   ```

   Update the bundle to the release (`/opt/lem`), then `sudo /opt/lem/deploy/host/provision.sh`
   (it lists anything missing) and `sudo /opt/lem/deploy/bin/lem-up`: coturn restarts with its log in
   `/var/log/lem-coturn` and its CLI on loopback, and `meter` starts. Check:

   ```sh
   sudo docker compose -p lem-turn ps                    # coturn, meter, warn running
   sudo ss -ltnp | grep 5766                             # 127.0.0.1:5766 only
   sudo cat /var/lib/lem/meter/status                    # ok, within 10 s
   sudo docker logs --since 5m lem-turn-meter-1 2>&1     # "relaymeter: metering", no "report not acknowledged"
   sudo /opt/lem/deploy/bin/lem-selfcheck status         # "warnings:" with nothing after it
   sudo grep -E '^(NoNewPrivs|CapEff)' /proc/$(pgrep -x turnserver)/status   # 1 and 0, as at the first start
   ```

   And on the CP, the reports arrive and are accepted:

   ```sh
   sudo docker logs --since 5m lem-cp-control-1 2>&1 | grep 'relay:'   # ends with "relay: open again" after step 2's fail-closed line
   sudo docker logs --since 2m lem-cp-nginx-1 2>&1 | grep relay/report | tail -3
   #   one line every 10 s, "addr":"<TURN static IP>", "status":200 (a 403 there: the address is not
   #   LEM_TURN_REPORT_FROM; any other status: lem-control refused it, and says why at Warn)
   ```

   The next `lem-selfcheck` run (every 5 minutes, `journalctl -t lem --since -10min`) logs no
   `WARNING`, and the `lem-turn-warning` health check stays green.
4. From a browser: the sidebar shows "Relay usage" with "Your machines" (and "Shared with you"); a relay-only terminal opens.

**Turning it off**: empty `LEM_TURN_ALLOWANCE` on the CP first (`lem-up`: no allowance, no report
route), then on the TURN instance (`lem-up`, which recreates coturn without `cli`, `cli-password`
and `verbose`, and without the log file: coturn 4.19.2 writes its container log either way; then
`sudo docker compose -p lem-turn --profile meter stop meter`). Usage already counted stays in the database.

**The meter's state.** `/var/lib/lem/meter/state.json` is the meter's place in coturn's log. If it
is lost, the meter reads the current `turn.log` from its start and charges it again: users are
over-charged for the part of the week it covers (and allocations logged only in `turn.log.1` make
their sessions' relayed bytes unmapped). Restore the directory from the instance, or accept it for
the month. A CP restored from a snapshot loses the usage counted since the snapshot (the meter's
later reports count again from there): users are under-charged, never over
([`backup-restore.md`](backup-restore.md)).

**A user over an allowance** is direct only, for that allowance's connections, until the 1st of
the next month (UTC), unless the operator changes that user's allowance:
`lem-admin entitle <user-id> relay=20GB --note "<why>"` (their own machines) or
`relay_shared=20GB` (what is shared with them); to cut a user's relay, set both keys
("Limits and abuse reports" below). The meter's log
(`docker logs lem-turn-meter-1`) records every `sessions ended`; the CP's records clamped or
unknown-handle reports at Warn.

### Limits and abuse reports (ADR-0011 §10.3, ADR-0010 §9)

ADR-0011 (publishing) was withdrawn on 2026-12-08; its sections on limits and reports cited here
stay in force for sharing. Publishing will not be built.

Every user has a plan (`free`, the only one). The relay allowance of the free plan is
`LEM_TURN_ALLOWANCE`, as above; its other limits are for sharing (ADR-0010, behind `LEM_SHARING`).
The block also holds publishing's keys (`publications`, `publication_creates_per_day`,
`publication_days`, `visitors_per_publication`, `visitors_per_engine`, `visitor_relay`,
`people_per_publication`, `warning_page`, `custom_hostnames`, `api_access`): they are still
required and checked, and nothing enforces them. They come from the **`plans` block** of
`control.json` (decided 2026-12-04, ADR-0011 §10.3):

- **No `plans` block: sharing is not limited.** This is what an unset `LEM_PLANS`
  gives (below), as before this release: every count is `unlimited`, `publication_days` is 90
  (the engine's longest grant), the warning page is on and API access off. `lem-admin entitle`
  says "this deployment configures no plans". Relay is still metered by `LEM_TURN_ALLOWANCE` alone.
- **A `plans` block** sets the free plan's limits. It must hold `free` (the only plan this release
  knows; another name is refused), and `free` must hold every key but `relay` (which stays
  `turn.allowance`; a `relay` key is refused), each in the syntax `entitle` takes (below; a count
  may be a JSON number). A user whose stored plan is one this release does not know gets the free
  plan's limits, never unlimited. An unknown key, a missing key, a key written twice (in any case)
  or a bad value stops `lem-control` and every `lem-admin` command at start, with the reason.
- **Without a `plans` block, `lem-control` logs a warning at every start** ("no plans block in the
  configuration: sharing and publishing are not limited"; publishing is withdrawn, so this means
  sharing), so a hosted `control.json` that lost its block does not go unnoticed.
- **Sharing needs explicit choices.** A deployment that turns sharing on (the bundle's
  `LEM_SHARING=on`, which renders `"sharing": {"enabled": true}`; `sharing.enabled` or
  `LEM_SHARING_ENABLED` by hand) must set `LEM_PLANS` to `free` or `unlimited` and `LEM_ABUSE_CONTACT`
  to its abuse mailbox: `lem-render` and `lem-up` refuse to go on otherwise, and `lem-control` refuses
  to start with sharing on and no `plans` block or no `abuse_contact`, each naming what to set.
- **Own tabs are off by default** (ADR-0014: a terminal or app opened in a browser tab of its own,
  under a `t` label host, outside the Workspace). The bundle's `LEM_OWN_TABS=on` in `lem.env` turns
  them on: `lem-render` writes `"own_tabs": {"enabled": true}` into `control.json`, and `lem-up`
  installs it and restarts `lem-control`; `off` (the default) or unset writes nothing, and any other
  value (`1`, `true`) is refused, naming the variable. By hand, `own_tabs.enabled` in
  `control.json`, or `lem-control`'s own `LEM_OWN_TABS=1` (a boolean, read from `lem-control`'s
  environment, which the bundle does not pass). They take effect only where the resource frames are
  on another site than the dashboard (`origin_suffix` on another registrable domain, the check app
  sharing uses): on a same-site deployment they stay off and `lem-control` logs so at start, and
  `lem-render` (so `lem-up`) warns when `LEM_ORIGIN_SUFFIX` is the dashboard's parent domain or under
  it, as sharing apps is only logged, not refused. Off, `POST /v1/tabs` and
  every `/__lem/tab/` route answer `not_found` and a `t` host gets the refusal page. No edge change:
  `t` hosts are label hosts, already under the wildcard certificate and DNS name, and the edge already
  strips `Cookie` there. A guest's tab needs sharing on too.
- **Workspaces and panes are off by default** (ADR-0015 step 2). The bundle's `LEM_PANES=on` in
  `lem.env` writes `"panes": {"enabled": true}` into `control.json`; `off` (the default) or unset
  writes nothing, and any other value is refused, naming the variable. By hand, `panes.enabled` in
  `control.json`, or `lem-control`'s own `LEM_PANES` (`on`, `off` or a boolean). On, `me.response`
  says `panes: true` and the dashboard migrates each user's workspace document to version 2 when
  they open it, and saves version 2. The control plane stores either version whatever the switch
  says. Turning it off again: [`upgrade.md`](upgrade.md), "Rolling back". No edge change.

**Recovering from a bad block.** While the block is refused, `lem-control` does not start and no
`lem-admin` command runs: each prints the reason (`config: plans.free.shares ...`) and exits.
Correct `LEM_PLANS` in `lem.env` (or, for a hand-edited `control.json`, the block itself) and run
`sudo /opt/lem/deploy/bin/lem-up`, which renders `control.json` again and restarts `lem-control`;
`lem-admin` works again at once. Nothing in the database depends on the block.

The bundle writes the block from `LEM_PLANS` in `lem.env`, which has no default (ADR-0011 §10.3's
ruling): `free` writes ADR-0011 §10.1's free column; `unlimited` writes a block in which every limit
is `unlimited` (`publication_days` 90, the warning page on, API access off); unset or empty writes
no block. Any other value is refused by `lem-render` and `lem-up`. A test (`TestBundlePlans` in
`internal/cp/entitlements`) checks both blocks against lem-control's own figures. **The hosted deployment sets
`LEM_PLANS=free`.** The block `free` writes, at the top level, is the one in
`internal/cp/config/example.json`:

```json
"plans": {
  "free": {
    "invitations_per_day": 20, "invitations_pending": 20, "shares": 25,
    "people_per_resource": 10, "guest_connections": 8, "publications": 3,
    "publication_creates_per_day": 20, "publication_days": 30,
    "visitors_per_publication": 20, "visitors_per_engine": 50, "visitor_relay": "5GB",
    "people_per_publication": 10, "warning_page": "on", "custom_hostnames": 1, "api_access": "off"
  }
}
```

The operator changes one limit for one user with an **override**, which a running control
plane reads at the user's next connection (for relay, also at the meter's next report, which ends
relayed sessions over a lowered allowance within about 10 s). `<user-id>` is the `u_…` id that
`lem-admin list` shows.

```sh
sudo /opt/lem/deploy/bin/lem-admin entitle u_01J…                                   # the plan, every limit, and where each comes from
sudo /opt/lem/deploy/bin/lem-admin entitle u_01J… relay=20GB --note "conference demo"  # an override; the note is required
sudo /opt/lem/deploy/bin/lem-admin entitle u_01J… relay=default                     # remove it: the plan's value again
sudo /opt/lem/deploy/bin/lem-admin entitle u_01J… relay_shared=20GB --note "demo"     # what is shared with them: its own allowance
sudo /opt/lem/deploy/bin/lem-admin entitle u_01J… plan=free                         # set the plan
```

Values: a whole number or `unlimited` for counts; `unlimited`, `0` or bytes (`500MB`, `7GB`) for
`relay` and `visitor_relay`; whole days, at most 90 (the engine's longest grant), for
`publication_days`; `on` or `off` for `warning_page` and `api_access`. `relay=0` turns relay off for
that user (direct only); `relay=unlimited` removes their limit and their usage line. Without
`LEM_TURN_ALLOWANCE` nothing is metered, and a relay override does nothing (the command says so).
These commands come with migration 13: a control plane from before it refuses the migrated
database, so rolling that upgrade back is restoring the snapshot taken before it
([`upgrade.md`](upgrade.md), "Migration 13"). `lem-admin help` lists the keys. Each change is recorded in the audit table as
`entitlement.set`, with the user and what was set (`relay=20GB`, `relay.cleared`, `plan=free`);
the note stays in `entitlement_overrides`.

**Abuse reports** (from Lem users; publishing, which would have taken them from anyone, is
withdrawn) are kept in the database for a
year (ADR-0011 §12.4; the control plane deletes older ones every hour) and read with `lem-admin
reports`:

```sh
sudo /opt/lem/deploy/bin/lem-admin reports                          # the newest 100
sudo /opt/lem/deploy/bin/lem-admin reports --since 7d               # made in the last 7 days (newest 100 of them)
sudo /opt/lem/deploy/bin/lem-admin reports --since 2026-12-01T00:00:00Z --limit 1000
```

`--since` takes a number of days (`7d`) or an RFC 3339 time; `--limit` is 1 to 1000 (default 100).
The list holds the newest `--limit` reports made since `--since`, printed oldest first, and its last
line says when older ones were left out. Each report: id, time, category, reporter (`anonymous` for
one not signed in), the user or grant reported, and the reporter's text, printed with control and
bidi characters removed. The categories are `phishing`, `malware`, `csam`, `copyright`, `spam` (an
unwanted invitation or share), `impersonation` (someone posing as another person or as Lem),
`harassment` (abuse aimed at the reporter) and `other`.

A report under a legal hold is never deleted, whatever its age, until the hold is lifted:

```sh
sudo /opt/lem/deploy/bin/lem-admin hold-report <report-id> on       # kept past the year; listed as "held"
sudo /opt/lem/deploy/bin/lem-admin hold-report <report-id> off      # the year applies again
```

Each change of a hold is audited (`report.held`, reason `on=<report-id>` or `off=<report-id>`),
in the same transaction. The hold column comes with migration 14, as do sharing's tables; a `csam` report is never deleted
either way. A report from that release on has an id of `rpt` and a ULID, no separator
(`rpt01JDX5Q0Z8K3M4N5P6R7S8T9RP`).

Every report is filed through one intake with in-memory limits (a restart forgets them; the intake
holds no IP address, only the reporter's /24 or /48): **10 an hour** per reporting user, **20 an
hour** per source network, **20 a day** naming one user or one grant, and **500 a day** for the
deployment. A report over a limit is refused and not stored; so is one naming a grant that does not
exist. Every refusal names the abuse mailbox, `LEM_ABUSE_CONTACT` in `lem.env` (`abuse_contact` in
`control.json`; the hosted deployment's is `abuse@lem.gg`), so the reporter can write there
instead.

`csam` reports are limited apart, so that nobody can fill a limit to keep one out: the shared daily
cap and the per-subject limit never refuse one. Only the reporter's own network (**3 a day**) and the
reporting user (**3 a day**), besides the hourly limits above, do. Past **1,000** `csam` reports in a
day, each is still stored, with its text cut to 280 bytes (the subjects and the time are kept).

The network limits hold at most 10,000 networks each and never forget a live one to make room.
While the hourly one is full, anonymous reports from the networks it does not hold share **100 an
hour**, and a signed-in reporter is held by their own limit. The control plane logs once a day when
the table fills or the `csam` ceiling is reached.

This release has no way to file a report yet (ADR-0011 §20: sharing brings the report action;
publishing's anonymous form is withdrawn with it); the list is empty until then.

The control plane logs new reports as a warning, at most once an hour, with the count since the last
line, and once a day if the daily cap is reached:

```sh
sudo docker logs lem-cp-control-1 2>&1 | grep 'WARNING: abuse reports:'
# ... level=WARN msg="WARNING: abuse reports: 3 new since the last alert; read them with lem-control admin reports" new=3
# ... level=WARN msg="WARNING: abuse reports: the daily cap of 500 is reached: further reports are refused until it frees" cap=500
```

These lines do not reach the alarm mail yet: `lem-selfcheck` does not read the control plane's log,
so `/healthz` stays `ok` (an owner follow-up). Until then, read the reports or the log by hand.

### Rotating the TURN secret

After a suspected leak, or with the coturn CLI password (relay allowance). It ends every relayed session
(ADR-0006 §6, H5 unmeasured), and changes every user's relay handle; coturn's restart resets the
quotas anyway.

1. Make the new secret and install it on both hosts, as in "Secrets" above (the same value), and,
   with a relay allowance, derive the meter's `turn-meter-key` from it again on the TURN instance
   (step 3 of "The relay allowance").
2. TURN instance: `sudo docker compose -p lem-turn restart coturn` (the entrypoint reads the file
   at every start), and with a relay allowance `sudo docker compose -p lem-turn --profile meter
   restart meter` (its report key derives from the secret; a new CLI password needs both coturn
   and meter restarted). CP instance: `sudo docker compose -p
   lem-cp restart control`. Until both run the new secret, the CP refuses the meter's reports
   (bad signature) and fails closed after 60 s: do the two hosts back to back.
3. Check: a relay-only terminal from the dashboard (the connection menu's "Relay only"), and
   `sudo docker logs --since 5m lem-turn-coturn-1 | grep -c 'allocation new'` above 0.

Credentials minted with the old secret before the restart stop working at once (coturn checks the
key at each new allocation); the dashboard reconnects with new ones.

### TLS: post-quantum key exchange and P-384 keys (2026-12-03)

What the bundle sets (ADR-0006 §4.2-§4.4, amended 2026-12-03): nginx prefers the hybrid
X25519MLKEM768, then P-384, then X25519 and P-256, and keeps TLS 1.2 for Route 53's HTTPS check;
coturn's `turns:` keeps TLS 1.2-1.3 with OpenSSL's default groups (the hybrid first); both
certificates get P-384 keys. **This bundle includes v0.1.4's control plane: deploy it only once
v0.1.4 is live.** Do the CP first, the TURN host separately at a quiet time (a coturn restart ends
every relayed session).

From the workstation, an `openssl` of 3.5 or later knows the group names. Without one, the pinned
coturn image's (OpenSSL 3.5.7), in a checkout: `. deploy/pins.env; ossl() { docker run --rm -i
--entrypoint openssl "$COTURN_IMAGE" "$@"; }`, then `ossl` for `openssl` below.

**The CP instance.**

1. **Baseline**, from the workstation, kept for step 5:

   ```sh
   for h in app.lem.gg aaaaaaaaaaaaaaaaaaaaa.u.lem.gg; do
     echo | openssl s_client -connect app.lem.gg:443 -servername "$h" -showcerts 2>/dev/null | grep -E '^ *[0-9] s:|^ +i:|a:PKEY'
   done | tee tls-before.txt      # the leaf: a:PKEY id-ecPublicKey, 256 (bit); i: Let's Encrypt, CN = E<n>
   curl -sS https://app.lem.gg/healthz                                     # ok
   ```

2. **The image.** On the CP instance, the running nginx must be the pinned one (OpenSSL 3.5.9;
   an older OpenSSL refuses the new `ssl_ecdh_curve` line):

   ```sh
   . /opt/lem/deploy/pins.env
   [ "$(sudo docker inspect --format '{{.Config.Image}}' lem-cp-nginx-1)" = "$NGINX_IMAGE" ] && echo pinned
   ```

   Then bring the bundle to the new commit (as [`upgrade.md`](upgrade.md) step 3 does).
3. **Test the new configuration** before anything loads it: `nginx -t` in a one-off container with
   exactly the compose files and variables `lem-up` uses (the image renders the templates first; the
   running nginx is untouched):

   ```sh
   sudo bash -c '. /opt/lem/deploy/bin/lem-common.sh && lem_load && lem_compose run --rm --no-deps -T nginx nginx -t -c /etc/lem-nginx/nginx.conf'
   #   nginx: configuration file /etc/lem-nginx/nginx.conf test is successful
   ```

   Anything else: stop here, the running nginx still serves the old configuration. The bundle
   test runs this command and sees it refuse an unknown group. Then `sudo /opt/lem/deploy/bin/lem-up`
   (it recreates nginx only when its compose service changed, which this change does not; nginx and
   coturn read their configuration by bind mount, so `lem-up` does not reload it).
4. **Restart nginx** (connections drop for a second; tabs reconnect), then check at once:

   ```sh
   sudo docker compose -p lem-cp restart nginx
   curl -sS https://app.lem.gg/healthz                                                    # ok
   echo | openssl s_client -connect app.lem.gg:443 -servername app.lem.gg 2>&1 | grep 'Negotiated TLS1.3 group'
   #   Negotiated TLS1.3 group: X25519MLKEM768
   echo | openssl s_client -connect app.lem.gg:443 -servername app.lem.gg -groups X25519:secp384r1 2>&1 | grep 'Peer Temp Key'
   #   Peer Temp Key: ECDH, secp384r1, 384 bits   (a classical client: P-384, by HelloRetryRequest)
   ```

   And in a browser: open `https://app.lem.gg` in Chrome, DevTools, Security: the connection is
   TLS 1.3 with X25519MLKEM768. (Browsers meet the new group order only now; the bundle test replays
   Go's handshakes, not a browser's.) **Rollback:** put the previous bundle's
   `deploy/nginx/templates/lem.conf.template` back and restart nginx.
5. **The key.** lego does not re-issue for a key type change alone, so force one renewal:

   ```sh
   sudo /opt/lem/deploy/bin/lem-renew --renew-force   # must end "a new certificate (...)" and "nginx reloaded"
   ```

   It uses the existing ACME account (its key keeps its type; CAA binds the account, not the key
   type) and the same CA, so ARI's `replaces` is accepted; not `--fresh`, which is for a change of
   CA. lem-renew reloads only a matching pair: if the new key and certificate do not match it says
   so, exits non-zero and leaves the running nginx on its previous pair (do not restart nginx then;
   run it again). The reload is a SIGHUP: WebSockets are kept. Then, from the workstation, the
   baseline again:

   ```sh
   for h in app.lem.gg aaaaaaaaaaaaaaaaaaaaa.u.lem.gg; do
     echo | openssl s_client -connect app.lem.gg:443 -servername "$h" -showcerts 2>/dev/null | grep -E '^ *[0-9] s:|^ +i:|a:PKEY'
   done | tee tls-after.txt; diff tls-before.txt tls-after.txt
   #   the leaf's a:PKEY now 384 (bit), for both names; its issuer still Let's Encrypt's ECDSA
   #   intermediate (CN = E<n>); the chain above it unchanged in kind
   ```

   and on the instance, that the files lego left are a pair (the same digest twice):

   ```sh
   sudo sh -c 'openssl x509 -noout -pubkey -in /var/lib/lem/lego/certificates/cp.crt | sha256sum; openssl pkey -pubout -in /var/lib/lem/lego/certificates/cp.key | sha256sum'
   ```

   Watch the `lem-app-https` alarm for at least 5 minutes. Route 53's checker offers TLS 1.2 or
   older (its documentation), and with a P-384 certificate a TLS 1.2 client must list P-384. If the
   check turns red now and nothing else explains it, that is the reason, and it is a false alarm,
   not an outage: no DNS record uses the health check (it only feeds the alarm), and browsers and
   engines are served. **Rollback:** `EC256` back in `deploy/control/compose.yaml` and another forced
   renewal. Mind Let's Encrypt's limit of 5 certificates for the same names a week: this step, a
   rollback and its retry use three.

**The TURN instance**, at a quiet time:

1. Bring the bundle to the new commit, `sudo /opt/lem/deploy/bin/lem-up`, then
   `sudo docker compose -p lem-turn restart coturn` (it ends every relayed session; the dashboard
   reconnects). From the workstation:

   ```sh
   echo | openssl s_client -connect turn.lem.gg:443 -servername turn.lem.gg 2>&1 | grep 'Negotiated TLS1.3 group'
   #   Negotiated TLS1.3 group: X25519MLKEM768
   ```

   **Rollback:** the previous bundle's `deploy/coturn/turnserver.conf`, restart coturn.
2. `sudo /opt/lem/deploy/bin/lem-renew --renew-force` (must end "a new certificate (...)" and
   "coturn reloaded its certificate"; SIGUSR2 keeps sessions), then the same checks: the leaf
   `a:PKEY` 384 (bit) and the issuer's kind unchanged (`-showcerts` before and after, on
   `turn.lem.gg:443`), and the pair on the instance (`turn.crt`, `turn.key` under
   `/var/lib/lem/lego/certificates`). Rollback: `EC256` in `deploy/turn/compose.yaml`, forced renewal.

### The byte stop tripped

The mail: the `lem-turn-tls` health check's alarm (coturn stopped, so TCP 443 refuses), often with
`lem-turn-2-network-out` (the Lightsail alarm of the TURN instance, `lem-turn-2`). On the TURN
instance:

```sh
sudo /opt/lem/deploy/bin/lem-selfcheck status   # this month: 1800 GB of 1800 GB; byte stop: holding (hosted: LEM_BYTE_STOP_GB=1800)
journalctl -t lem | grep 'BYTE STOP'              # when, and the count
sudo docker logs lem-turn-coturn-1 2>&1 | grep 'allocation new' | sed -n 's/.*username=<[0-9]*:\([a-z2-7]*\)>.*/\1/p' | sort | uniq -c | sort -rn | head
```

The last line counts allocations per relay handle: one handle far above the rest is one user's app.
coturn is also the only STUN server, so relay and STUN are both off, for everyone, until the month
ends (UTC) or you act: a connection works only where the browser reaches the machine at its own
address (one network, or a machine with a public address), and the CP's self-check logs a notice
that STUN does not answer (`journalctl -t lem | grep NOTICE`; [`self-host.md`](self-host.md), "Relay
and STUN"). The notice leaves the CP's `/healthz` alone, so `lem-app-https` still means the control
plane itself. Act:

- A hostile or broken app: find its user (`lem-admin list` shows users; the handle is
  HMAC(secret, user id), so compare with a handle the CP mints for each suspect, or ask), then
  `lem-admin disallow …`, and restart coturn to drop its allocations.
- Then decide whether to lift the stop this month. Lightsail bills only outbound bytes beyond the
  bundle's allowance (`micro_3_0`: 2 TB, the hosted stop's 1800 GB leaves room), at $0.09/GB; the
  self-check counts in and out. To lift it, raise `LEM_BYTE_STOP_GB` in `/etc/lem/lem.env` (say to
  1900) and run `lem-selfcheck`: it starts coturn again, and stops it again at the new figure. At the next month coturn starts by itself.
- Never stop the self-check timer to get relay back: it is the cost bound.

A rebuilt TURN instance starts counting from zero, but Lightsail's count for the month does not
reset: seeding it is a step of the rebuild ([`backup-restore.md`](backup-restore.md) "Rebuilding the
TURN instance"), with `sudo /opt/lem/deploy/bin/lem-selfcheck seed <GB>`.

### Reading the alarms

| Mail | Means | Do |
|---|---|---|
| `lem-app-https` ALARM | `https://app.lem.gg/healthz` failed 3 checks: nginx or lem-control down, or a warning on the CP | `curl -sS https://app.lem.gg/healthz`: `warning` → `journalctl -t lem \| grep WARNING` (a certificate within 14 days: `lem-renew` and its log; the disk over 80 %: `df -h`, `docker system df`; the clock: `timedatectl`); no answer → `docker compose -p lem-cp ps`, `docker logs lem-cp-control-1` |
| `lem-turn-tls` ALARM | TCP 443 on `turn.lem.gg` refuses: coturn is down, or **the byte stop**, or **the firewall stop** | `lem-selfcheck status` ("byte stop: holding", "firewall stop: holding" and the warning saying why); if neither, `docker compose -p lem-turn ps` and coturn's log |
| `lem-turn-warning` ALARM | the TURN self-check holds a warning (certificate, disk, clock), or could not run at all; coturn still runs | `journalctl -t lem \| grep WARNING` on the TURN instance; "the self-check failed" → `systemctl status lem-selfcheck` and `journalctl -u lem-selfcheck` (a broken lem.env, Docker down, the metadata) |
| `lem-*-network-out` ALARM | more than 1 GB (CP) or 3 GB (TURN) left the instance in two of three 5-minute periods | CP: nginx's log by address (`docker logs lem-cp-nginx-1 \| jq -r .addr \| sort \| uniq -c \| sort -rn \| head`); TURN: the handle count above. The byte stop bounds TURN's cost; nothing but this alarm bounds the CP's (ADR-0006 §9.3) |
| Budgets: `lem-monthly` | actual or forecast spend over $30 this month | AWS Billing → Bills, by service; usually transfer: the two rows above |
| `lem-app-https` with `/healthz` saying "the self-check failed" | the CP self-check could not run (`OnFailure=`) | `systemctl status lem-selfcheck`, `journalctl -u lem-selfcheck` |
| `… OK` | the alarm cleared | nothing |

An alarm you cannot explain within a day: take a manual snapshot of `lem-cp` and stop the
instance's public traffic (`put-instance-public-ports` with SSH only) before investigating further.

## The bundle test

`scripts/bundle-test.sh` runs both production compose files, the bundle's scripts and its
configuration in containers, with no route out, against fakes (a throwaway CA, Let's Encrypt's test
server, a Route 53 that enforces the rendered IAM policy, the fake OIDC provider), and for every
security-relevant setting plants the defect and sees its check fail. [`deploy/test/README.md`](../../deploy/test/README.md)
lists what it proves and what only a real instance can show (provisioning, nftables, the systemd
units and their ordering, CAA, AWS itself: the drill and §10's steps check them).
