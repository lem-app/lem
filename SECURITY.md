# Security policy

## Reporting a vulnerability

Email **security@lem.gg**. Do not open a public issue, pull request or Discord thread for a
vulnerability.

Include:

- the affected part: engine, control plane, dashboard, browser runtime, installer, or the hosted
  service at app.lem.gg
- the version: `lem version` for the engine, the release tag, or the commit if you built from
  source
- your OS and, for anything in the browser, the browser and its version
- what the issue is and what an attacker gains
- steps to reproduce, or a proof of concept
- a suggested fix, if you have one

Test only against your own account and your own machines, or against a control plane you host
yourself ([self-hosting](./docs/operations/self-host.md)). Do not access other people's data or
disrupt the hosted service.

We will reply, work on a fix, and agree a disclosure date with you before anything is
published. Fixes are announced as GitHub Security Advisories and in the release notes.

## Supported versions

Only the [latest release](https://github.com/lem-app/lem/releases/latest) gets security fixes.
Update the engine with `lem update`; a self-hosted control plane is upgraded as in
[docs/operations/upgrade.md](./docs/operations/upgrade.md).

## Verifying releases

Every release and `install.sh` is signed with minisign. The key and how to check a download are
in the [README](./README.md#release-key).

## Security model

Lem has three parts: **Lem Engine** on each of your machines, the **control plane** (app.lem.gg, or
your own), and the **dashboard** in your browser. Terminal and app traffic goes directly between
the browser and the engine over WebRTC, encrypted end to end; a TURN relay, used while no direct
path works, sees only encrypted bytes.

The relay does see the addresses of both ends, and when and how much passes through it. Your browser
can ask it for an address when it connects or restores a connection, so it can learn of a session it
carries none of. Of a session whose direct path is slow to work it carries the first seconds, and it learns
when that session moves to the direct path, because the traffic stops.

### The control plane

The control plane signs you in (through Google, GitHub or another OpenID Connect provider),
introduces your browser to your machines, and signs a short-lived **permit** for every connection
and every operation. It never holds a machine's private key and never sees terminal or app
content. Creating, renaming, stopping and updating go to a machine sealed under a secret that
machine makes, so what the control plane relays and stores does not say which it was. It does see
metadata: who connects to which machine and resource, when, and from which IP addresses. It stores
the names of your machines and workspaces and the layout of your workspaces, and can read them, unless
`sealed_names` is on in its configuration (off by default). Then the dashboard encrypts them under a key
that only your browsers and machines hold, as soon as one of your machines answers it, and sends no
readable one from there on. What was stored readable before stays stored. Without a Lock, a control plane
that cheats can still ask a machine for that key as if it were one of your browsers. A browser that is new
to your account believes the control plane when it says that nothing is encrypted yet. A browser that has
never heard of your Lock, while every machine that would say so is off, or hidden by the control plane, can
still give the key to a machine that nobody vouched for. Where a page stays open while Lock goes off and on
again, and the control plane keeps that from it, the control plane can read the names and the layout saved
from that page until the page hears of the new Lock. Without a Lock, after you remove a machine, changes go
on under the old key until the next one is stored. The names of terminals and apps are stored encrypted and
not read; one that an older engine sends unencrypted is not stored. It never stores terminal titles or screen
contents. Something you share has a name of
its own, which the control plane, the person you share it with and whoever opens the invitation
link can read. It is cleared from the live database when the share ends; backups keep it until they
expire.

The control plane keeps a copy of the signed changes of a **Lock**, so that a machine that was off when a change was
made gets it as it connects. Only your own machines hand the copy over and get it, and only those on an engine that
speaks version 16 of the control channel. The control plane can read in it:

- for each passkey, its ID and public key, the password manager or model of key it is from, whether it can sync,
  how a browser reaches it, and when it was added and removed;
- for each change, which passkey signed it, at which address of Lem, and at which addresses the lock works; what the
  passkey's authenticator reports with a signature: that you were present and verified, whether the passkey is backed
  up, and a count of signatures; and an ID of the key that the passkeys' names are encrypted under, not the key;
- the public key of a browser that was unlocked with it, and from when until when.

Beside the copy it keeps, for each machine, which lock it is on and the last change it is known to have, so whoever
has the database or a backup can see which machine may still accept a removed passkey.

The names you give your passkeys are encrypted and not read. Nothing in the copy opens a machine. Each machine
checks every change itself, so the control plane cannot make one up or alter one. It can hold one back, and a machine
then goes on accepting a removed passkey until a browser that has the change opens it. A machine cannot tell that a
change is held back. The copy is deleted once Lock is off on every machine that was on it, or those machines are
removed. Deleted data can stay in the database file until it is written over, and backups keep it until they
expire. The details, down to each field, are in [the Lock protocol](./docs/protocol/lock.md#the-control-planes-copy).

An app's address opened outside its frame (pasted, or opened in a new browser tab) is never written
down on the host, which is not the same as never sent: a Chromium or Firefox browser that has opened
the app in its own tab before keeps the address to itself, but any other browser, and WebKit (Safari)
always, sends the path and query in that one request to nginx and the control plane, which neither
log nor store them.

The control plane is trusted with your authority. Anyone who controls it, or who can read and
rewrite its traffic, can do whatever you can do on every enrolled machine: open terminals, run
operations, obtain the secret that seals them, keep connections alive, enrol machines, and hand
your browser a false machine key to sit in the middle of a live connection. That includes **a TLS-terminating proxy or load balancer
in front of it**: treat such a proxy as part of the control plane. What it cannot do: extract a
machine's private key, or decrypt connections it recorded but did not tamper with. A stolen
permit-signing key alone mints permits but cannot deliver them to a machine.

### What the engine enforces by itself

The engine opens no TCP listener and uses no fixed or well-known port, unless you turn on a **Local port** for a
[service of another of your machines](#access-between-your-machines): that one is on `127.0.0.1` alone. While a connection is open
it holds ordinary ephemeral UDP sockets for that connection only. It connects out to the one
control plane it enrolled with and checks every permit itself, whatever the control plane says: the signature against the keys it
pinned at enrolment, that the permit names this machine, your account and the exact resource, its
expiry (permits live 60 seconds, with 30 seconds of clock tolerance), and that it has not been
revoked. Each connection is bound to the browser's own WebRTC certificate, so a permit is useless
without the browser that asked for it. Only the owner's permits are admitted, except for what the
owner shared; shares are kept on the engine. With Lock on, the engine
refuses a grant that the control plane held back until after the share was removed, within the limits
[Lock](docs/protocol/lock.md#what-lock-does-not-do) states. A connection holds a 5-minute lease that the control
plane renews while your browser stays connected to it. The engine refuses to run as root.

The dashboard's Update button asks a machine to update Lem Engine to the release the control plane
offers (its operator's `LEM_ENGINE_RELEASE`, else the release its deploy script verified, else the control plane's own release version). The
machine decides: it updates only for your own permit, only to a version newer than its own (to a
release candidate only from a candidate of the same version), and its installer installs
only a release signed with the key the machine pinned, refusing a downgrade or a change of a stored
format without someone at a terminal. So whoever controls the control plane can at most make a
machine install a genuine, newer Lem release.

Anything running as your user on the machine has your authority there: it can connect to Lem's
terminal holder and read the engine's key and state. That includes a container that mounts your home or runtime
directory.

### Access between your machines

A machine reaches a service on another of your machines once you give it access, and none has any before that.
The bytes go over the same kind of connection as a terminal's, and the control plane and the relay cannot read
them. The machine with the service keeps the list of who has access, and checks the other machine's key against
it on every connection. Access lasts 90 days, and your unlocked or signed-in dashboard renews it.

- **A grant gives the port,** not a part of it: whatever the service lets a client do, that machine may do. A
  service that asks for no password is open to every machine you give access, and one on an SSH port gives a shell.
- **On the machine that has access,** every program of the user Lem runs as can use it, through `lem connect` or the
  socket behind it. A **Local port** is open to more: as **TCP**, to every program and user of that machine, to
  containers on its network, and to web pages opened there, as far as the service takes what a browser sends. As
  **HTTP**, requests from pages of other sites are refused; other programs and users are not. Another user of the
  machine can also use up the port's places and so keep you out of the service while the port is on.
- **With Lock off** the control plane can give access between your machines, as it can open a terminal. With Lock
  on it can give none, and **All machines** means those in the list your passkey signed.
- **It goes on without you.** Signing out, everywhere too, ends no access between machines. Taking the access away
  ends it, and so do removing either machine and disabling the account; so, under Lock, do turning Lock on, removing
  a passkey and signing out other browsers, after which you choose what to keep. A machine you removed may still be
  trusted by one that is off, or that the control plane keeps the change from, until that access runs out.
- **The control plane sees** which machine reaches which service, when, for how long, and from which addresses, and a
  relay sees how much. The control plane stores, by ID, who has access to what on each machine as that machine
  last reported it, the access you took away that a machine has yet to hear of, and, with Lock on, the signed list
  of the machines in your network, by ID and key. The names of services are encrypted and not read.
- **A copy of a machine** has the access of the original. A machine that comes back with an older copy's state is
  let reach none of the others until you say it was you, or remove it.

### Browser isolation

The dashboard holds your session cookie but no private key. Every terminal and every app runs in
its own frame on its own browser origin (a host of its own under the frames' domain), so an app's
script cannot read the dashboard, other apps, terminals or other machines. Frames get no camera,
microphone, geolocation or clipboard reading; they may write the clipboard, and apps may go full
screen. A frame never receives your session cookie or a permit.

### Sessions and step-up

After each sign-in Lem asks whether you trust the browser. Until you say so, the session ends when the
browser closes and after 12 hours at most; a browser that reopens its last tabs may keep it until then.
In a browser you trust, it ends after 7 days without use and after 30 days at most. **Sign out** in a
browser you do not trust also removes what Lem kept there, what Lock kept included. Two things stay: a
change to your lock that no machine has confirmed yet, with the lock's history and the machines' keys, and
the data of apps opened in their own tab. It does not sign you out of your sign-in provider.

Trusting a browser needs a step-up, a trip back to your sign-in provider, within the last 10 minutes. The
dashboard makes one for every Trust; the control plane also takes one made for something else, such as
sharing or adding a machine. A provider you are still signed in to there may let the step-up through
without asking for anything.

Adding or removing a machine needs a sign-in within the last 10 minutes; in a browser you do not trust,
the sign-in that opened the session does not count. The sign-ins page lists your sessions and has
**Sign out everywhere**. Your account is only as safe as your sign-in provider's: turn on two-factor
authentication there.

### Terminal screens kept in the browser

In a browser you said you trust, the dashboard keeps the last screen of up to 8 of your own terminals
for an hour, so that a refresh shows them at once: what was in sight, never what was above it. A
terminal shared with you is never kept, nor is anything where Lock does not let the browser in. The
screens are encrypted, in the storage of the dashboard's own origin, which no terminal or app can read.
They are not sent anywhere.

Half of each key is in the browser, where script cannot export it, and the control plane derives the other
half for as long as you are signed in. It keeps neither, and is never sent a screen. Copied browser files
alone open none once the session is over. There are three limits to that:

- While you are signed in, whoever has a copy of your browser profile can open the screens in it. Where
  Lock is on, that includes screens from after the pass ran out, if no page of the dashboard has been
  opened since: the terminals themselves refuse that copy.
- The hour is kept by the page, not by the key. A copy taken within it opens for as long as the sign-in
  lasts.
- The control plane's half can be derived again after sign-out by whoever holds the permit key and the
  session's ID, which the control plane keeps in its records.

They go from the browser, and from the page that shows one, after that hour (with no page of the
dashboard open, at its next visit), at sign-out, when you stop trusting the browser, when Lock shuts it
out, when another account signs in, when the machine is removed or the terminal ends, and when you turn
them off under **Settings**, **Security**. A screen that shows after a refresh is there before the
machine has answered: it can show briefly for a machine that then refuses. Nothing typed on it is sent.

### A lost or copied machine key

A machine's key can remove that machine from your account, as `lem uninstall` does when you say yes. It
can remove no other, and the removal is for good. Whoever holds the key could already take the machine's
place.

A copy of a machine, such as a cloned disk image, holds the same key. Say yes on the copy, and the
original is removed from your account too. To uninstall only the copy, answer no.

There is no key rotation. If a machine's key is lost, the machine is reinstalled, or you think its
state was copied, remove the machine in the dashboard, run `lem uninstall --purge-state` on it if
you still can, and add it again as a new machine. The control plane records an alert in its audit
log when a copy and the original both connect, and lets that machine reach none of your others until you answer the
notice in the dashboard; while the original is offline, a copy goes unnoticed.

### Accepted risks

- **An app's own script** can use its own connection as you would, read everything in its own
  origin (cookies included), and relay that connection to someone else while its tab is open and
  for up to 5 minutes after. It can draw fake prompts and fake browser chrome inside its frame, and
  in full screen over the whole page. Lem never asks for a password inside a frame.
- **After sign-out**, an app that opened a blank window of its own origin can write its storage
  back. Apps opened in their own tab keep their data until they are opened there again.
- **Program copy.** Once you allow it for a machine, anything printed in a terminal on that machine,
  including hosts you connect to from it, can replace your clipboard while you use that terminal.
  Each copy is shown. Lem never reads your clipboard.
- **Sign-ins that end on the machine.** The address you paste to finish one holds the sign-in's code. The
  engine makes one request with it, to the program that asked or one above it in its terminal, at the port
  on `localhost` that was named and that it listens on. It checks that program with the kernel, but cannot
  tell an honest one from another of your own programs in that terminal: finish only a sign-in you started.
- **Paste.** A multi-line paste into a terminal is not confirmed, so text an app put on the
  clipboard runs as typed.
- **The port of a service, with Lock on,** is the control plane's word, so the control plane can hide the line
  that warns that a service gives a shell. It gains no access and no key by it.
- **A machine's signed report of its access, with Lock on,** is cut short past its size limit, about 66 KiB, and
  access left out of a cut report is not shown on the page, unless it names a machine you removed. The page does not
  renew that access either, so it can run out, 90 days after it was last given or renewed.
- **Access between your machines, with Lock on,** can be taken away by the control plane, which can hold a newer list
  of your machines back or say that access is ending. It cannot give any.
- **Whoever serves the dashboard's code** has your full authority in the browser. Self-hosting
  moves that trust to you.
- **First install.** `curl … | sh` is protected only by TLS. Check `install.sh` with minisign first
  if that matters to you (see the [README](./README.md#release-key)).
