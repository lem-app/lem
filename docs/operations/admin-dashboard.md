# The admin dashboard

Read-only pages about what the control plane holds, for the person who runs it: who signed up,
who is stuck, who relays how much, which engine versions are out, what happened to a user or a
machine. They change nothing; every change stays a `lem-control admin` command on the host
([`deploy.md`](deploy.md), "Everyday operations"). The pages and their behaviour are in
[`docs/design/admin.md`](../design/admin.md); where it runs, how it is reached and what keeps it
safe in [ADR-0012](../adr/0012-admin-dashboard.md).

There is no public address, no sign-in and no port. lem-control serves the pages on a Unix
socket on the control-plane host, `/var/lib/lem/admin/admin.sock`, which only the members of the
host group `lem-admin` can open. You reach it with an SSH forward, and the pages ask once for an
access token that lem-control writes beside the socket: your SSH key, that group and the token are
the whole login.

## Turning it on

On the CP instance, in `/etc/lem/lem.env`:

```sh
LEM_ADMIN_DASHBOARD=on
# Display only: the relay page's monthly budget line, the TURN instance's LEM_BYTE_STOP_GB
# (hosted: 1800GB). Empty: no budget line.
LEM_ADMIN_RELAY_BUDGET=1800GB
```

Then:

```sh
sudo /opt/lem/deploy/bin/lem-up                 # renders "admin" into control.json, restarts lem-control
sudo usermod -aG lem-admin ubuntu               # once per SSH login; then log out and in again
```

`lem-up` creates the system group `lem-admin` and sets the directory `/var/lib/lem/admin` to 2750,
owner 10001, group `lem-admin`: lem-control's socket (0660) and token file (0640) in it get the
group. Provisioning creates the directory, and `lem-up` creates it on a host upgraded in place.
It is on the disk, not in `/run`, so that after a reboot Docker can restart lem-control before
`lem-up` runs. While the group has no members `lem-up` says so, with the `usermod` line. A changed
`control.json` restarts lem-control, so every open tab reconnects once (ADR-0006 §9.2), as for any
other change to `lem.env`.

If the dashboard cannot start (the directory's mode or owner is wrong, or something other than a
socket sits at `admin.sock`), lem-control logs the error and serves the public service without
it: `sudo docker logs lem-cp-control-1 2>&1 | grep admin`, then `sudo /opt/lem/deploy/bin/lem-up`.

## Opening it

On your laptop:

```sh
ssh -N -L 127.0.0.1:8445:/var/lib/lem/admin/admin.sock ubuntu@<CP_IP>
```

and open <http://127.0.0.1:8445/admin/>. The page asks for the access token; in another terminal:

```sh
ssh ubuntu@<CP_IP> cat /var/lib/lem/admin/admin.token
```

and paste what it prints. The tab keeps it until you close it (never in the address bar). The
token changes whenever lem-control restarts (an upgrade, a change to `lem.env`, a reboot): the
page then asks again, and the same command prints the new one.

`Ctrl-C` closes the tunnel, and with it all access. Any free local port works in place of 8445.
Keep the `127.0.0.1:` in the forward: it binds your laptop's loopback only.

From a shell, the API wants the token in one header:

```sh
curl -H "Lem-Admin: $(ssh ubuntu@<CP_IP> cat /var/lib/lem/admin/admin.token)" http://127.0.0.1:8445/admin/api/v1/system
```

## What it shows, and never shows

Overview (what needs attention, the numbers), Users and one user, Machines and one machine,
Enrollments, Sign-ups (with sign-up open, the newest users and the disabled ones; with an
allowlist, its entries, refused sign-ups and users no entry admits), Relay (this month's usage, per
user, against `LEM_ADMIN_RELAY_BUDGET`, in bytes, never money), the Audit log and System (versions,
the configuration that is not secret, the permit-signing keys' ids and states, the database). Every
list and page shows a user's email beside their id, and a machine's name beside its id (the
operator's decisions of 2026-12-06): Users, Machines (name and owner's email), Enrollments
(approver, the machine it became or replaces), Sign-ups (the newest and disabled users, the user an
entry is bound to, users no entry admits), Relay, Reports (reporter, subject) and the Audit log
(user, machine). The Users list's search matches a part of an email, and the Machines list's a part
of a machine's name or its owner's email; neither goes in the page's URL. An allowlist entry's own
address (perhaps nobody's account yet) appears only in the one row you reveal; a name only on the
user's own page.

Never shown: session cookies, enrollment codes and challenges, continuity tokens, permits, the
TURN secret and relay credentials, the meter's key, OIDC client secrets, the permit-signing private
key, anything a terminal or app shows, a machine's resource names or ports, the Workspace's tabs.
The control plane does not hold provider tokens. The full list is
[`docs/design/admin.md`](../design/admin.md) §8.

## The audit of views

Each page that shows account data records an `admin.viewed` audit event: the view (`users`,
`user`, `machine`, `relay`, ...) and the host uid of the SSH login that opened the socket in its
reason (`user.uid1000`: `id -u` on the host names the login), and the viewed user, machine, enrollment or allowlist entry in its usual column. No Lem
actor and no address: the operator is not a Lem user, and the request came over the host's
socket. The same view of the same subject is recorded once per 10
minutes, so refreshing or paging adds nothing. The Audit log page hides `admin.viewed` unless you
choose its group, so reading the log does not feed itself.

## Troubleshooting

| What you see | Why, and what to do |
|---|---|
| `ssh` prints `open failed: connect failed: Permission denied` | your SSH login is not in `lem-admin`, or this session started before you were added: `sudo usermod -aG lem-admin <user>`, then a new SSH session (`id` lists `lem-admin`) |
| `connect failed: No such file or directory` | nothing listens: `LEM_ADMIN_DASHBOARD` is not `on` in `/etc/lem/lem.env`, `lem-up` has not run since, lem-control is not running, or the dashboard could not start (`sudo docker logs lem-cp-control-1 2>&1 \| grep admin`) |
| the page asks for the token again | lem-control restarted since you pasted it: `ssh ubuntu@<CP_IP> cat /var/lib/lem/admin/admin.token` prints the new one |
| `cat: ... Permission denied` for the token | your SSH login is not in `lem-admin` (as for the socket) |
| `open failed: administratively prohibited` | the host's sshd forbids forwarding to sockets (`AllowStreamLocalForwarding no` or `DisableForwarding yes`); allow it for your login |
| the page answers 421 | the browser asked for another name: open `http://127.0.0.1:8445/admin/` (`localhost` and `[::1]` work too), not a hosts-file alias or the server's name |
| the API answers 401 to `curl` | the request lacks the current token in `Lem-Admin` |
| `https://app.lem.gg/admin/` answers 404 | as designed: the public name never serves the admin pages (ADR-0012 §2.4) |
| "the UI is not installed" | the lem-control image predates the admin pages (a release without `share/admin`): the API still answers; upgrade ([`upgrade.md`](upgrade.md)) |

## Self-hosting

The same, on your control-plane host with your own SSH user: `sudo usermod -aG lem-admin <you>`,
then `ssh -N -L 127.0.0.1:8445:/var/lib/lem/admin/admin.sock <you>@<your CP host>` and
`ssh <you>@<your CP host> cat /var/lib/lem/admin/admin.token` for the token. Set
`LEM_ADMIN_RELAY_BUDGET` to your relay's `LEM_BYTE_STOP_GB` (`900GB` for the example's), or leave
it empty. The pages show your own `public_origin` in their banner, so two control planes are told
apart.

## The residual risk: your own laptop

While the tunnel is open, any process on your laptop that can reach `127.0.0.1:8445` can reach
the pages, another OS user's included, but reads nothing without the access token, which lives
only on the host and in your tab. Browsers' requests from other sites are refused (ADR-0012
§2.3). A process that can read your browser's memory or your terminal can still take the token: do
not forward the admin socket from a shared machine, and close the tunnel when you are done.

## Turning it off

```sh
sudo sed -i 's/^LEM_ADMIN_DASHBOARD=.*/LEM_ADMIN_DASHBOARD=off/' /etc/lem/lem.env
sudo /opt/lem/deploy/bin/lem-up
```

`control.json` loses its `admin` key and lem-control restarts without the listener; `lem-up`
removes the socket and the token and makes `/var/lib/lem/admin` 0700 root (the directory stays:
lem-control's mount needs it). The `lem-admin` group stays, harmless; `sudo gpasswd -d <user> lem-admin` takes a login
out of it.
