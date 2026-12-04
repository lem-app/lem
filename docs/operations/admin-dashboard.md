# The admin dashboard

Read-only pages about what the control plane holds, for the person who runs it: who signed up,
who is stuck, who relays how much, which engine versions are out, what happened to a user or a
machine. They change nothing; every change stays a `lem-control admin` command on the host
([`deploy.md`](deploy.md), "Everyday operations"). The pages and their behaviour are in
[`docs/design/admin.md`](../design/admin.md); where it runs, how it is reached and what keeps it
safe in [ADR-0012](../adr/0012-admin-dashboard.md).

There is no public address, no sign-in and no port. lem-control serves the pages on a Unix
socket on the control-plane host, `/run/lem-admin/admin.sock`, which only the members of the host
group `lem-admin` can open. You reach it with an SSH forward: your SSH key and that group are the
whole login.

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

`lem-up` creates the system group `lem-admin` and the directory `/run/lem-admin` (2750, owner
10001, group `lem-admin`: lem-control's socket in it gets the group, mode 0660). While the group
has no members it says so, with the `usermod` line. `/run` is emptied at every boot; `lem-up`
(`lem-stack.service`) makes the directory again before it starts lem-control. A changed
`control.json` restarts lem-control, so every open tab reconnects once (ADR-0006 §9.2), as for any
other change to `lem.env`.

## Opening it

On your laptop:

```sh
ssh -N -L 127.0.0.1:8445:/run/lem-admin/admin.sock ubuntu@<CP_IP>
```

and open <http://127.0.0.1:8445/admin/>. `Ctrl-C` closes the tunnel, and with it all access.
Any free local port works in place of 8445. Keep the `127.0.0.1:` in the forward: it binds your
laptop's loopback only.

From a shell, the API wants one header: `curl -H 'Lem-Admin: 1' http://127.0.0.1:8445/admin/api/v1/system`.

## What it shows, and never shows

Overview (what needs attention, the numbers), Users and one user, Machines and one machine,
Enrollments, Sign-ups (the allowlist and refused sign-ins), Relay (this month's usage, per user,
against `LEM_ADMIN_RELAY_BUDGET`, in bytes, never money), the Audit log and System (versions, the
configuration that is not secret, the permit-signing keys' ids and states, the database).
Lists show ids, never emails or names; an email or name appears only on a user's own page and in
one allowlist row you reveal.

Never shown: session cookies, enrollment codes and challenges, continuity tokens, permits, the
TURN secret and relay credentials, the meter's key, OIDC client secrets, the permit-signing private
key, anything a terminal or app shows, a machine's resource names or ports, the Workspace's tabs.
The control plane does not hold provider tokens. The full list is
[`docs/design/admin.md`](../design/admin.md) §8.

## The audit of views

Each page that shows account data records an `admin.viewed` audit event: the view as its reason
(`users`, `user`, `machine`, `relay`, ...) and the viewed user, machine, enrollment or allowlist
entry in its usual column. No actor and no address: the operator is not a Lem user, and the
request came over the host's socket. The same view of the same subject is recorded once per 10
minutes, so refreshing or paging adds nothing. The Audit log page hides `admin.viewed` unless you
choose its group, so reading the log does not feed itself.

## Troubleshooting

| What you see | Why, and what to do |
|---|---|
| `ssh` prints `open failed: connect failed: Permission denied` | your SSH login is not in `lem-admin`, or this session started before you were added: `sudo usermod -aG lem-admin <user>`, then a new SSH session (`id` lists `lem-admin`) |
| `connect failed: No such file or directory` | nothing listens: `LEM_ADMIN_DASHBOARD` is not `on` in `/etc/lem/lem.env`, `lem-up` has not run since, or lem-control is not running (`sudo docker logs lem-cp-control-1`) |
| `open failed: administratively prohibited` | the host's sshd forbids forwarding to sockets (`AllowStreamLocalForwarding no` or `DisableForwarding yes`); allow it for your login |
| the page answers 421 | the browser asked for another name: open `http://127.0.0.1:8445/admin/` (`localhost` and `[::1]` work too), not a hosts-file alias or the server's name |
| the API answers 403 to `curl` | the request lacks `Lem-Admin: 1` |
| `https://app.lem.gg/admin/` answers 404 | as designed: the public name never serves the admin pages (ADR-0012 §2.4) |
| "the UI is not installed" | the lem-control image predates the admin pages (a release without `share/admin`): the API still answers; upgrade ([`upgrade.md`](upgrade.md)) |

## Self-hosting

The same, on your control-plane host with your own SSH user: `sudo usermod -aG lem-admin <you>`,
then `ssh -N -L 127.0.0.1:8445:/run/lem-admin/admin.sock <you>@<your CP host>`. Set
`LEM_ADMIN_RELAY_BUDGET` to your relay's `LEM_BYTE_STOP_GB` (`900GB` for the example's), or leave
it empty. The pages show your own `public_origin` in their banner, so two control planes are told
apart.

## The residual risk: your own laptop

While the tunnel is open, any process on your laptop that can reach `127.0.0.1:8445` can read the
pages, another OS user's included. Browsers' requests from other sites are refused (ADR-0012 §2.3);
local processes are not. Do not forward the admin socket from a shared machine, and close the
tunnel when you are done.

## Turning it off

```sh
sudo sed -i 's/^LEM_ADMIN_DASHBOARD=.*/LEM_ADMIN_DASHBOARD=off/' /etc/lem/lem.env
sudo /opt/lem/deploy/bin/lem-up
```

`control.json` loses its `admin` key and lem-control restarts without the listener; `lem-up`
removes the socket and makes `/run/lem-admin` 0700 root (the directory stays: lem-control's mount
needs it). The `lem-admin` group stays, harmless; `sudo gpasswd -d <user> lem-admin` takes a login
out of it.
