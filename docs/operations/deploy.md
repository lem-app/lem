# Running Lem: the deployment bundle and its runbook

The bundle in [`deploy/`](../../deploy) runs Lem's control plane and relay on two small instances; the hosted service and self-hosters run the same bundle ([`self-host.md`](self-host.md)).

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
| Permit-signing key | CP `/var/lib/lem/control/permit-signing.key` | made by lem-control at its first start | only on withdrawal: `lem-admin new-permit-key` with the server stopped (the old key is withdrawn for good and every machine's epoch is raised) |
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

   `LEM_ROLE=cp` on the CP instance, `turn` on the TURN instance. On Lightsail the values are the
   example's, except three: `LEM_BYTE_STOP_GB=1800` on the TURN instance (a `micro_3_0`, 2 TB of
   transfer a month; the example's 900 is for a 1 TB instance), and
   `LEM_TURN_ALLOWANCE=7GB` (both) with `LEM_TURN_REPORT_FROM` (CP), set as "The relay allowance"
   below says, once the instances run. Fill in `LEM_ACME_EMAIL`, the two client ids,
   `LEM_AWS_HOSTED_ZONE_ID` and `LEM_CP_PUBLIC_IP` (CP), leave `LEM_CONTROL_IMAGE` for later and
   `LEM_TURN_PUBLIC_IP`/`LEM_TURN_PRIVATE_IP` empty (TURN: they come from the instance metadata).
   `LEM_PRIVATE_DROP=172.26.0.0/16` is Lightsail's private network.

2. `ssh ubuntu@HOST sudo /opt/lem/deploy/host/provision.sh`. Never enable Ubuntu's
   `nftables.service`: its `/etc/nftables.conf` flushes the whole ruleset, Docker's included. Run
   it again at any time; it ends with the list of what is still missing.
3. Copy the secrets in (above), and on the CP instance load the image
   ([`upgrade.md`](upgrade.md) "Getting an image onto the instance") and set `LEM_CONTROL_IMAGE`.
4. Certificates: [`lightsail.md`](lightsail.md) steps 7 and 8.

No swap file: each container's memory limit keeps the hosts inside their 1 GB each.

## First start, before DNS is published

On the CP instance:

```sh
sudo /opt/lem/deploy/bin/lem-admin allow google owner@example.org    # the owner, before anyone signs in
sudo /opt/lem/deploy/bin/lem-up
sudo /opt/lem/deploy/bin/lem-admin list                              # one entry, not yet bound
```

**What `systemctl` shows.** After a hand-run `lem-up`, `systemctl is-active lem-stack` says
`inactive` while the containers run: expected (`Type=oneshot`, enabled for the next boot only).
After a boot it says `active (exited)`, or `failed` if that `lem-up` failed (`journalctl -b -u
lem-stack`). It is no health check: the containers (`sudo docker ps`) and `/healthz` are. Once it
is active, `systemctl start lem-stack` does nothing, so after any change run `lem-up` itself (or
`systemctl restart lem-stack`).

On the TURN instance: `sudo /opt/lem/deploy/bin/lem-up`, then `sudo ss -ulpn` and `sudo ss -tlpn`:
only coturn's sockets on 3478, 443 and the relay range, sshd, and Docker's 9201.
coturn always allows its own address as a peer, so the host firewall's
output rules are what keep relay clients off these listeners: `sudo nft list chain inet lem_host
output` shows the 169.254.169.254 rule and four `fib daddr type local` rules for uid 64534
([`coturn.md`](coturn.md)), `sudo /opt/lem/deploy/bin/lem-selfcheck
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
hosts-file entry (`CP_IP app.example.org` and `CP_IP aaaaaaaaaaaaaaaaaaaaa.u.example.org`):

```sh
r="--resolve app.example.org:443:$CP_IP --resolve aaaaaaaaaaaaaaaaaaaaa.u.example.org:443:$CP_IP"
curl -sS $r https://app.example.org/healthz                                   # ok
curl -sSI $r https://app.example.org/ | grep -i -e strict-transport -e content-security -e x-frame
#   Strict-Transport-Security: max-age=31536000, a Content-Security-Policy, no X-Frame-Options
curl -sSI $r https://aaaaaaaaaaaaaaaaaaaaa.u.example.org/ | grep -i strict-transport
curl -sS -o /dev/null -w '%{http_code}\n' $r -H 'Origin: https://evil.example' -X POST https://app.example.org/auth/logout   # 403
curl -sS -o /dev/null -w '%{http_code}\n' $r --http2 -H "Cookie: x=$(head -c 700000 /dev/zero | tr '\0' a)" https://app.example.org/v1/me   # 401, not 400/494
curl -sS -o /dev/null -w '%{http_code}\n' $r --http1.1 -H "Cookie: x=$(head -c 700000 /dev/zero | tr '\0' a)" https://app.example.org/v1/me # 401
openssl s_client -connect "$CP_IP:443" -servername nothing.example.org </dev/null 2>&1 | grep -c 'BEGIN CERTIFICATE'   # 0
```

**The sign-up gate check** (with `LEM_SIGNUP=allowlist`; the hosted service now runs `open`, a public
alpha, where any account is admitted and this check does not apply). In a browser with the hosts
entry, sign in at `https://app.example.org` with an account that is *not* allowed (a second Google
account). It must end on "No access yet", and on the CP instance `sudo
/opt/lem/deploy/bin/lem-admin list` must show no new user (a refused sign-in writes no row; the
"users no entry admits" section stays absent), while the log shows the refused `(iss, sub)`: `sudo
docker logs lem-cp-control-1 2>&1 | grep -i refused`. Then sign in as the owner: admitted, and
`lem-admin list` shows the entry bound to the owner's subject.

Then the relay: run [`coturn.md`](coturn.md)'s checks against `turn.example.org`. When all of this
holds, publish the `app` and `*.u` records ([`lightsail.md`](lightsail.md) step 9), then create the
health checks and alarms (steps 10-11).

## Everyday operations

**Allowing someone.** `sudo /opt/lem/deploy/bin/lem-admin allow google them@example.org` (or
`github`); a refused sign-in's exact form is in the log, `lem-admin allow <provider> <issuer>
<subject>`. **Removing someone**: `lem-admin disallow <provider> <email>`: their sessions are revoked
within a minute and their connections end within about two. `lem-admin list`
shows everything.

**Logs.** `sudo docker logs lem-cp-control-1`, `lem-cp-nginx-1` (JSON lines, no query strings),
`lem-turn-coturn-1`; the host scripts log to the journal under the tag `lem`:
`journalctl -t lem --since today`. Retention: 20 MB × 10 files per container, about 14 days at the
alpha's volume (`json-file` rotates by size only).

**Restarts.** `sudo docker compose -p lem-cp restart control` (or run `lem-up` after a change): every
open tab reconnects once, without a click, if it is over within a lease. Never
`docker compose down` on the CP instance: there is no need, and `up` alone recreates what changed.

### The relay allowance

The hosted service sets `LEM_TURN_ALLOWANCE=7GB` on **both** instances; `lem.env.example`
leaves it empty, for self-hosters.

**Two allowances per user**: `relay=` for their own machines, `relay_shared=` for what is shared
with them (`LEM_TURN_SHARED_ALLOWANCE`, CP only; empty, the hosted service's choice, is the same
size as `LEM_TURN_ALLOWANCE`). **To restrict a
user, set both**: `relay=0` alone leaves them relaying through anything a second account shares
with them, at the shared allowance.

The shared allowance's default, the own one's size, gives an account a second allowance once
anyone shares with it: two accounts sharing with each other relay 4 × the allowance a month, not
2 ×. Set `LEM_TURN_SHARED_ALLOWANCE` smaller (`2GB`, say) to bound that; the admin Relay page's
projection sums both pools.

**Restart coturn once after the CP update that brings the two pools** (`sudo docker compose -p
lem-turn restart coturn` on the TURN instance, after the CP is up): coturn checks a credential
only at a session's first allocation, so an allocation made before the update stays charged to the
guest's own allowance until it ends. The restart drops every allocation.

**Fail closed.** The CP refuses relay to everyone (`relay: fail closed` at Warn) when no report has
arrived for 60 s, or when over 50 MB of unattributed relayed usage was reported in 5 minutes. It
clears by itself.

**Keep the TURN instance on IPv4 only** for the CP: nginx passes reports from
`LEM_TURN_REPORT_FROM`, a single IPv4 address. If either instance gets an AAAA record or an IPv6
route, the meter may reach the CP over IPv6, every report is refused with 403, and after 60 s relay
is off for everyone.

**Turning it on** (both instances, back to back: from about 20 s after step 2's restart of
`control` until step 3's meter reports, the CP fails closed, so new connections are direct only;
coturn's restart in step 3 makes every relayed tab reconnect once). When it comes with a new
release, upgrade the CP first as [`upgrade.md`](upgrade.md)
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
   curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://app.example.org/v1/relay/report   # 403: not from the TURN address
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

### Limits and abuse reports

The bundle writes the `plans` block of `control.json` from `LEM_PLANS` in `lem.env`. **The hosted deployment sets
`LEM_PLANS=free`.**

**Recovering from a bad block.** While the block is refused, `lem-control` does not start and no
`lem-admin` command runs: each prints the reason (`config: plans.free.shares ...`) and exits.
Correct `LEM_PLANS` in `lem.env` (or, for a hand-edited `control.json`, the block itself) and run
`sudo /opt/lem/deploy/bin/lem-up`, which renders `control.json` again and restarts `lem-control`;
`lem-admin` works again at once. Nothing in the database depends on the block.

The operator changes one limit for one user with an **override**, which a running control
plane reads at the user's next connection (for relay, also at the meter's next report, which ends
relayed sessions over a lowered allowance within about 10 s). `<user-id>` is the `u_…` id that
`lem-admin list` shows. `lem-admin help` lists the keys.

The control plane logs new reports as a warning, at most once an hour, with the count since the last
line, and once a day if the daily cap is reached:

```sh
sudo docker logs lem-cp-control-1 2>&1 | grep 'WARNING: abuse reports:'
# ... level=WARN msg="WARNING: abuse reports: 3 new since the last alert; read them with lem-control admin reports" new=3
# ... level=WARN msg="WARNING: abuse reports: the daily cap of 500 is reached: further reports are refused until it frees" cap=500
```

These lines do not reach the alarm mail yet: `lem-selfcheck` does not read the control plane's log,
so `/healthz` stays `ok`. Until then, read the reports or the log by hand.

### Rotating the TURN secret

After a suspected leak, or with the coturn CLI password (relay allowance). It ends every relayed session
and changes every user's relay handle; coturn's restart resets the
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

### TLS

**Before restarting nginx on a new bundle**, test the new configuration: `nginx -t` in a one-off container with
exactly the compose files and variables `lem-up` uses (the running nginx is untouched):

```sh
sudo bash -c '. /opt/lem/deploy/bin/lem-common.sh && lem_load && lem_compose run --rm --no-deps -T nginx nginx -t -c /etc/lem-nginx/nginx.conf'
#   nginx: configuration file /etc/lem-nginx/nginx.conf test is successful
```

Anything else: stop here, the running nginx still serves the old configuration.

**A key type change.** lego does not re-issue for a key type change alone, so force one renewal:

```sh
sudo /opt/lem/deploy/bin/lem-renew --renew-force   # must end "a new certificate (...)" and "nginx reloaded"
```

Route 53's checker offers TLS 1.2 or
older (its documentation), and with a P-384 certificate a TLS 1.2 client must list P-384. If the
`lem-app-https` check turns red now and nothing else explains it, that is the reason, and it is a false alarm,
not an outage: no DNS record uses the health check (it only feeds the alarm), and browsers and
engines are served.

### The byte stop tripped

The mail: the `lem-turn-tls` health check's alarm (coturn stopped, so TCP 443 refuses), often with
`lem-turn-network-out` (the Lightsail alarm of the TURN instance, `lem-turn`). On the TURN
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
| `lem-app-https` ALARM | `https://app.example.org/healthz` failed 3 checks: nginx or lem-control down, or a warning on the CP | `curl -sS https://app.example.org/healthz`: `warning` → `journalctl -t lem \| grep WARNING` (a certificate within 14 days: `lem-renew` and its log; the disk over 80 %: `df -h`, `docker system df`; the clock: `timedatectl`); no answer → `docker compose -p lem-cp ps`, `docker logs lem-cp-control-1` |
| `lem-turn-tls` ALARM | TCP 443 on `turn.example.org` refuses: coturn is down, or **the byte stop**, or **the firewall stop** | `lem-selfcheck status` ("byte stop: holding", "firewall stop: holding" and the warning saying why); if neither, `docker compose -p lem-turn ps` and coturn's log |
| `lem-turn-warning` ALARM | the TURN self-check holds a warning (certificate, disk, clock), or could not run at all; coturn still runs | `journalctl -t lem \| grep WARNING` on the TURN instance; "the self-check failed" → `systemctl status lem-selfcheck` and `journalctl -u lem-selfcheck` (a broken lem.env, Docker down, the metadata) |
| `lem-*-network-out` ALARM | more than 1 GB (CP) or 3 GB (TURN) left the instance in two of three 5-minute periods | CP: nginx's log by address (`docker logs lem-cp-nginx-1 \| jq -r .addr \| sort \| uniq -c \| sort -rn \| head`); TURN: the handle count above. The byte stop bounds TURN's cost; nothing but this alarm bounds the CP's |
| Budgets: `lem-monthly` | actual or forecast spend over $30 this month | AWS Billing → Bills, by service; usually transfer: the two rows above |
| `lem-app-https` with `/healthz` saying "the self-check failed" | the CP self-check could not run (`OnFailure=`) | `systemctl status lem-selfcheck`, `journalctl -u lem-selfcheck` |
| `… OK` | the alarm cleared | nothing |

An alarm you cannot explain within a day: take a manual snapshot of `lem-cp` and stop the
instance's public traffic (`put-instance-public-ports` with SSH only) before investigating further.
