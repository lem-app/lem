# Lock

Signing in to your account is enough to open your machines from any browser. **Lock** adds a passkey:
your fingerprint, face, screen lock or a security key. With Lock on, your machines open for you only
in a browser that is signed in and that you have unlocked with one of the lock's passkeys. Each
machine checks this for itself. Unlocking opens every machine of the lock in that browser, for 30
days.

Lock is off until you turn it on. It needs Lem Engine 0.3.0 or later on each machine. If Settings
shows no Lock section, it is not offered where you signed in
([self-hosting](./operations/self-host.md#lock)).

- [Turning it on](#turning-it-on)
- [Unlocking another browser or device](#unlocking-another-browser-or-device)
- [Your passkeys](#your-passkeys)
- [Every 30 days](#every-30-days)
- [Turning it off](#turning-it-off)
- [If you lose every passkey](#if-you-lose-every-passkey)
- [What a machine says about its lock](#what-a-machine-says-about-its-lock)
- [What Lock does not do](#what-lock-does-not-do)

## Turning it on

**First, make sure you can get a terminal on each machine without Lem**: at its keyboard, over SSH,
or on your provider's console. If you lose every passkey, that is the way back.

In **Settings**, press **Turn on Lock**, then **Create passkey**. The browser creates it, on this
device or wherever you choose. Then press **Use passkey** to use it once. Nothing is locked before
that.

- What is open on those machines closes. Programs in your terminals keep running.
- Every share ends. Lem lists them first, and you can tick the ones to share again. The people you
  share with need no passkey.
- A machine that is offline is not locked. When it is back, press **Lock** beside it in Settings.
- A machine you add later from an unlocked browser is locked from the start.

Then [add a second passkey](#your-passkeys).

## Unlocking another browser or device

Sign in as usual, then press **Use passkey**. Your browser finds the passkey:

- **On this device**, it asks for Touch ID, Face ID, Windows Hello or a PIN.
- **On a phone or tablet**, choose that in the browser's window and scan the code it shows. Both
  devices need Bluetooth on.
- **On a security key**, plug it in or hold it to the device.

Lem tells the browser which passkeys belong to your lock, so that it does not offer one from a lock
you turned off.

After you unlock with a phone or tablet, Lem offers once to add a passkey on the device in front of
you, so that you do not need the phone there again. As always, the new one is confirmed with a passkey
you already have. If you say no, **Add passkey** is still in Settings. Say no on a computer that is
not yours.

If a passkey cannot be reached:

- One kept in Windows Hello, or in a single browser's own profile, works only there. No other device
  can use it. Unlock there and add another passkey.
- Firefox on Linux cannot use a passkey on a phone. Use Chrome or Edge, or a security key.

## Your passkeys

Settings lists the lock's passkeys: where each is kept, whether it can sync between your devices, and
when it was added. Any one of them opens every machine of the lock. There can be eight.

**Add a second one, kept somewhere else.** It is what protects you from losing the first. If your only
passkey is on one laptop, add one on your phone or a security key.

Press **Add passkey**, create it, then confirm with a passkey you already have. If this device has
one, that is Touch ID or whatever it uses. Signing in to your account again is never enough, so
somebody who gets into your account cannot add a passkey of their own. The new one opens nothing until
it is confirmed.

Each passkey has a name. You can change the one Lem fills in when you create it, or press **Rename**
later. Lem starts from what a web page can know: "Apple Passwords" for a passkey that syncs there,
"Mac · Brave" for one kept in a browser. A rename asks for one of your passkeys, because the name is
what you go by when you remove one. All your unlocked browsers show the same names, and
`lem lock status` prints them. The control plane cannot read them, within
[the same limit](#what-lock-does-not-do) as the names of your terminals. It can learn that a passkey
has a name and that it changed.

When a passkey is added or removed, or Lock is turned off or on again, your other browsers show it in
a bar at the top of the page. If it was not you, press **Review** and remove the passkey you do not
know. Each browser checks this against the lock's signed history, but the bar has limits:

- It shows only when you open Lem.
- Somebody at that browser can dismiss it there. Your other browsers still show it.
- A browser that has forgotten your lock cannot tell what is new. If the lock has more than one
  passkey, it says how many instead.

Your machines can also send a notification to your iPhone or iPad when a passkey is added or Lock is
turned off. It goes from the machine to Apple's push service, and the control plane has no part in it.
You need Lem on the Home Screen with notifications on. Each machine may send its own. Somebody with a
terminal on a machine can stop that machine from sending.

**To remove one**, press **Remove** beside it and confirm with another. Do this when you lose a
device.

- Everything open closes, shares end, and every other browser has to be unlocked again. The lost
  device may have held one that was unlocked.
- A machine that is offline still accepts the removed passkey, until it is back online and one of your
  browsers brings it the change. Settings names it. [What to do about it](#what-lock-does-not-do).
- The last passkey cannot be removed. Add another first, or turn Lock off.

**Delete a removed passkey from your password manager too.** It opens nothing, but it may still be
offered. Look for the dashboard's address: each entry carries your email address and the date it was
created. Check the date, so that you do not delete one you still use. A name you give a passkey in Lem
does not show there.

- **Apple**: the [Passwords app](https://support.apple.com/guide/passwords/mchl77e2cb66/mac).
- **Windows Hello**: [Settings > Accounts > Passkeys](https://learn.microsoft.com/windows/security/identity-protection/passkeys/)
  in Windows 11.
- **A browser or another password manager**: its own list of passkeys or passwords.

Where the browser allows it and it is safe, Lem tells your password manager that a passkey is no
longer used, and the password manager may hide or delete it. When you turn Lock off, Lem renames the
entry to say that it is old, where the browser allows that. Many cannot be told, so check.

## Every 30 days

Unlocking lasts 30 days in each browser. In the last three, Lem says when your passkey is due, and
using it then starts a new 30 days. If the time runs out, terminals and apps close in that browser
until you unlock it. Programs in your terminals keep running. An app loses what you had not saved in
it.

You can be asked sooner:

- Signing out ends it.
- A private window forgets it when it closes.
- Safari [clears what a site keeps](https://webkit.org/tracking-prevention/) after 7 days of using
  Safari without a tap, click or key press on that site. Lem added to the Home Screen is exempt.

## Turning it off

In Settings, press **Turn off** and confirm with your passkey. Any browser signed in to your account
can then open your machines. A machine that is offline stays locked until it is back and you open Lem
in this browser. Keep your passkeys until every machine is off.

Turning Lock on again makes a new lock, with a new passkey.

**For one machine only**, run this in a terminal on it. It needs no passkey, and asks before it does
anything:

```sh
lem lock off
```

That machine does not take the same lock again. To lock it with the others:

1. In an unlocked browser, open the machine in the dashboard and press **Remove machine**.
2. In the same browser, add a machine, and run the line it gives you on the machine, in a terminal
   outside Lem. This ends the terminals that are open in Lem there.

## If you lose every passkey

There is no reset and no recovery code. Lock comes off at each machine:

1. **Check that they are all lost.** Run `lem lock status` in a terminal on a machine. It lists the
   passkeys that open it. If you still have one, unlock with it, add a new passkey, and remove the lost
   ones. You can stop here.
2. **On every machine, run `lem lock off`** and answer `y`. From then until Lock is on again, any
   browser signed in to your account can open that machine.
3. **In Settings, turn on Lock again**, with a new passkey. Then add a second.

You do not have to remove the machines or add them again. Your files and terminals stay.

For step 2 you need a terminal that does not depend on the lost passkeys: the machine's own keyboard
and screen, SSH, or your provider's console. A browser that is still unlocked works too, until its 30
days end: open a terminal on each machine in it and run the command there.

**A machine you cannot get a terminal on in any of these ways stays shut to you.** What is on it is
still there, but Lem cannot open it.

## What a machine says about its lock

`lem lock status`, in a terminal on the machine, changes nothing and shows:

- whether Lock is on, off, or cannot be read. A machine that cannot read its lock lets nobody in, and
  `lem lock off` is the way out;
- when Lock was turned on, and with which passkey;
- the passkeys that open the machine, when each was added, and whether it can sync;
- the machine key.

**To check that a browser is talking to your machine**, compare that key. In Settings, open the
machine's **More** menu under Lock, choose **Verify**, and enter the machine key the command printed.

## What Lock does not do

Lock's exact rules are in the [protocol](./protocol/lock.md), and what Lem as a whole protects is in
the [security model](../SECURITY.md#security-model).

**A new browser trusts the first answer it gets.** A browser that has never met your lock learns from
the control plane whether there is one, and which key each machine has. It could be told that there is
no lock, or be shown a false machine in place of yours; your real machines still refuse it. If a new
browser does not ask for your passkey, do not use it until you have looked at Lock in Settings and
[verified the machine](#what-a-machine-says-about-its-lock). The same holds after a browser has
forgotten what it knew.

**The dashboard's own code is trusted.** Your passkey's window does not show what you are approving. A
page that lies could use one touch for anything the lock allows, turning it off included.
Self-hosting moves that trust to you.

**Names.** With Lock on, the control plane cannot read what your terminals and apps are called, as
long as the dashboard's code is honest. It may have read a name you gave before you turned Lock on. It
can always read the names of your machines and workspaces, and of anything you share.

**A machine with Lock off can be locked by someone else.** Whoever controls the control plane could
turn on a lock of their own there and shut you out. `lem lock status` shows when that happened, and
`lem lock off` undoes it.

**A machine that was off does not know that you removed a passkey.** It goes on accepting that passkey
until it is back online and one of your browsers that has the change has Lem open. Nothing puts a time
limit on that. A removed passkey opens nothing by itself: it also takes a browser signed in to your
account. So if a device is lost or stolen:

1. **Remove its passkey** in Settings.
2. **Press Sign out other browsers.** It ends your other sign-ins too, the lost device's among them. If
   that device can sign in to your account again, stop that at your sign-in provider.
3. **If a machine was off at the time, open Lem once that machine is back**, in the browser where you
   removed the passkey. Leave it open until Settings no longer names the machine.

**One browser cannot be cut off by itself.** An unlocked browser opens every machine until its 30 days
end. If you leave one unlocked somewhere, press **Sign out other browsers** in Settings: every other
browser then needs your passkey again, and shares end.

**Apps and terminals in their own tab** can stay open for up to 30 days, also after you sign out in
that browser. Close them, or use **Sign out other browsers** from an unlocked browser.

**People you share with** need no passkey. The control plane says who your guest is, until the share
ends.

**What is already on a machine stays.** Lock does not undo what was done there before: a program left
running, a key added to `authorized_keys`. A program that runs as you on the machine can do what you
can, turning Lock off included.

**Two changes at once.** If you change the lock in two browsers while some machines are offline, your
machines can end up with different passkeys. Lem does not mix the two sides or choose between them. In
Settings it names the machine under "This machine has different passkeys", and you put it right there:
run `lem lock off` in a terminal on it, then [remove it and add it again](#turning-it-off). Until you
do, it may still accept a passkey you removed. To avoid this, wait for a change to reach every machine
before you make the next one in another browser.

**Backups.** Restoring an older copy of Lem's `lock.json` brings back a passkey you removed since,
until one of your browsers brings the machine the later changes.

**Older versions.** An engine from before 0.3.0 knows nothing of Lock and opens for any browser signed
in to your account. Update it, then press **Lock** beside it in Settings.
