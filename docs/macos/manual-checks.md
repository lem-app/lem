# macOS: the owner's checks on a real Mac

What the GitHub macOS runners cannot show (ADR-0008 §9.2, P1.10, and the items phase 2 left
unverified), checked once on a real Apple-silicon Mac before the darwin release gate opens
(branch `feat/macos-release-gate`), and again for each new macOS major version.

The runners have SIP off, pre-grant Full Disk Access, never show a dialog, and cannot log out,
reboot or run FileVault. This list is exactly those gaps. Everything else (install, both
LaunchAgents, update, rollback, the detached uninstall, `curl | sh`, `lem update` over HTTPS) runs
on every change in `macos.yml` and `macos-installer.yml`.

**No Developer ID is needed.** The checks use the **test releases** that `macos-installer.yml`
builds (v0.1.0 and v0.2.0, `lem_testkeys` builds pinning test key A, `2D44DC0FC8A4922B`), served
over HTTPS on `127.0.0.1`. Their `lem version` says `TEST BUILD`: that is expected. Nothing is
published, and the production release key is not used.

## Read this first: a throwaway account, and a test build that trusts a public key

**Everything runs in a separate, throwaway standard macOS user, `lemcheck`,** created in step 0
and deleted with its home folder in step 15. Your own account only creates and deletes it and
downloads the kit. So the test build, its LaunchAgents and Login Items, its logs, its Files and
Folders and Local Network answers, and its enrollment all live in `lemcheck` and go with it. You
switch between the two with fast user switching; both stay logged in.

**The test build trusts a key whose secret is public.** Test key A's secret key is committed to
the repository (`internal/release/testdata/minisign/test-a.key`). The `lem` these checks install
accepts any release signed with it: `lem update --from DIR`, `LEM_DOWNLOAD_URL=…`, or the kit's
`install.sh` pointed at a mirror would install whatever such a release holds, as `lemcheck`. Nothing
updates by itself (Lem has no automatic update), and `lem update` without `--from` fetches GitHub's
production releases, which this build refuses. Therefore:

- run steps 3 to 13 in one sitting, and do not leave the test build installed overnight;
- never run `lem update`, `install.sh` or `curl … | sh` in `lemcheck` except exactly as written here;
- **if anything goes wrong, or you stop early, run the [bail-out](#bail-out) section** before
  anything else. It removes the machine in the dashboard, uninstalls, and deletes the account.

## What each step settles

| Step | Settles | ADR-0008 |
|---|---|---|
| 3, 4 | `curl \| sh` writes no quarantine; the ad-hoc binary runs with SIP on; the "Background Items Added" notice; a real sign-in and enrollment | §3.3, §6.11 |
| 5 | a quarantined (browser-downloaded) binary is blocked, and `xattr -d` is the way out | §3.3, P1.10 |
| 6 | a terminal from another device; TCC (Files and Folders, Full Disk Access) for a pane reading `~/Documents` | §6.5, P1.10 |
| 7 | an app from another device; the Local Network question, its wording ("a.out" or "lem") | §6.11, Q9, P1.10 |
| 8 | update and rollback in a real login session; whether the Local Network question returns | §6.7, §6.11 |
| 9 | Login Items: what it lists; a job turned off there shows in `launchctl print-disabled`; the error `lem` gives then | §6.11, phase 2 N4 |
| 10 | logout and login: both jobs come back, terminals do not | §6.3, P1.10 |
| 11 | reboot, FileVault: down until someone logs in; `kern.bootsessionuuid` changes; the stale socket is replaced | §6.3, P1.10 |
| 12 | a revoked agent under launchd (Q4: how noisy is the respawn) | §6.7, Q4 |
| 13 | `lem uninstall` typed in a Lem terminal (the detached re-run); what Login Items keeps after it | §6.7, phase 2 |

## How to run it

- Every step says which account it runs in: **[you]** (your own, an administrator) or
  **[lemcheck]**. Use **Terminal.app**, not a Lem terminal, unless a step says otherwise. In
  `lemcheck`, two tabs: **A** runs the release server, **B** everything else.
- The blocks are zsh, macOS's default shell. Paste them a block at a time. Each block starts with
  `setopt interactivecomments`, so that its `#` lines can be pasted too.
- In `lemcheck`, every block writes what it prints into `~/lem-check/report/`. Step 14 packs it
  into `/Users/Shared`, where your account can read it.
- Take a **screenshot of every macOS dialog or notification** (Shift-Command-5), and note what you
  answered. Name them after the step: `07-local-network.png`. Screenshots taken in `lemcheck` land
  on its desktop: step 14 copies them out.
- If a result differs from "Expect", carry on unless the step says stop, and write one line on it
  in `~/lem-check/report/notes.txt`.

## 0. [you] Prerequisites, and the throwaway account

You need an Apple-silicon Mac on macOS 15 or later, Homebrew, and a second device with a browser
(a phone will do). Homebrew's tools are shared by every account on the Mac, so `lemcheck` uses
yours; it installs nothing itself.

```zsh
setopt interactivecomments
brew install tmux minisign gh
gh auth status || gh auth login
# The account must not exist yet, nor the kit directory: stop if either does.
id lemcheck 2>&1; ls -d /Users/lemcheck /Users/Shared/lem-check-kit 2>&1
```

**Expect:** `id: lemcheck: no such user` and `No such file or directory` twice. **Stop** if not.

Create the standard (non-administrator) account. It asks for your password (sudo) and then for
the new account's password, twice; pick a throwaway one.

```zsh
sudo sysadminctl -addUser lemcheck -fullName "Lem check (delete after)" -password -
id lemcheck; dscl . -read /Users/lemcheck UserShell NFSHomeDirectory
```

**Expect:** a uid (501 or above, not yours), shell `/bin/zsh`, home `/Users/lemcheck`.

Turn on fast user switching if it is off: **System Settings > Control Center > Fast User
Switching > Show in Menu Bar**.

## 1. [you] Fetch the test releases of the commit under test

Pin the commit first, then find **that commit's** run (not "the latest"), and download its kit by
run ID into a new shared directory.

```zsh
setopt interactivecomments
BRANCH=refactor/platform
SHA="$(git ls-remote https://github.com/lem-app/lem.git "refs/heads/$BRANCH" | cut -f1)"
echo "commit under test: $SHA"
T0="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
gh workflow run macos-installer.yml --repo lem-app/lem --ref "$BRANCH"
RUN=""
until [ -n "$RUN" ]; do
  sleep 5
  RUN="$(gh run list --repo lem-app/lem --workflow macos-installer.yml --event workflow_dispatch --limit 20 \
    --json databaseId,headSha,createdAt --jq "[.[] | select(.headSha == \"$SHA\" and .createdAt >= \"$T0\")][0].databaseId // empty")"
done
echo "run $RUN"
gh run watch "$RUN" --repo lem-app/lem --exit-status
mkdir /Users/Shared/lem-check-kit
gh run download "$RUN" --repo lem-app/lem -p 'macos-test-releases-*' -D /Users/Shared/lem-check-kit
ls -d /Users/Shared/lem-check-kit/macos-test-releases-*
```

**Expect:** the run succeeds (all its jobs); exactly one directory `macos-test-releases-<run>-<attempt>`.
**Stop** if `mkdir` says the directory exists, or if there is more than one. Then:

```zsh
setopt interactivecomments
cd /Users/Shared/lem-check-kit && mv macos-test-releases-* releases && chmod -R a+rX . && cd releases
{
  echo "commit $SHA run $RUN"
  gh run view "$RUN" --repo lem-app/lem --json headSha,headBranch,conclusion,url
  ls -l . v0.1.0 v0.2.0
  echo "quarantine attributes: $(xattr -lr . | grep -c com.apple.quarantine)"
} 2>&1 | tee /Users/Shared/lem-check-kit/01-kit.txt
```

**Expect:** `headSha` is the commit printed above; `v0.1.0/` and `v0.2.0/` each hold `install.sh`,
`install.sh.minisig`, `lem-release.txt`, `lem-release.txt.minisig` and three tarballs, one of them
`lem_…_darwin_arm64.tar.gz`; `fixture-darwin-arm64` is there; `quarantine attributes: 0`.

## 2. [lemcheck] First login, and the release server (tab A)

From the fast-user-switching menu, log in as `lemcheck`. Finish (or skip) the setup assistant;
decline Apple Account, iCloud, Siri and analytics. Open Terminal.app:

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
mkdir ~/lem-check ~/lem-check/report && cd ~/lem-check
cp -R /Users/Shared/lem-check-kit/releases ./releases && cp /Users/Shared/lem-check-kit/01-kit.txt report/
{
  id; sw_vers; uname -m; sysctl -n machdep.cpu.brand_string
  echo "tmux: $(command -v tmux) $(tmux -V)"; echo "minisign: $(minisign -v)"
  csrutil status; fdesetup status; spctl --status
  echo "auto login user: $(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>&1)"
  ls -d ~/.local ~/.config ~/Library/LaunchAgents/gg.lem.* 2>&1
  launchctl list | grep gg.lem
} 2>&1 | tee report/00-mac.txt
install -m 0755 releases/fixture-darwin-arm64 ./fixture
mkdir tls && ./fixture gen-cert -dir tls
./fixture serve -root releases -addr 127.0.0.1:8443 -cert tls/server.crt -key tls/server.key -log server.log
```

**Expect:** `uid=…(lemcheck)`; `arm64`; macOS 15 or later; `System Integrity Protection status:
enabled`; `ls` finds nothing; then the server keeps running. It listens on `127.0.0.1` only. If
macOS asks whether `fixture` may accept incoming network connections, answer **Deny** and note
it. Leave tab A open until step 13.

## 3. [lemcheck] Install with `curl | sh`, enrolled to app.lem.gg (tab B)

`CURL_CA_BUNDLE` makes `curl` (and so `install.sh`) trust the server's test CA; nothing is added
to any keychain. Run this at the terminal: it asks you questions.

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
cd ~/lem-check
export CURL_CA_BUNDLE="$HOME/lem-check/tls/ca.crt"
curl -fsSL https://127.0.0.1:8443/v0.1.0/install.sh | LEM_DOWNLOAD_URL=https://127.0.0.1:8443/v0.1.0 sh 2>&1 | tee report/03-install.txt
```

When it shows the enrollment code: on your **other device**, sign in at `https://app.lem.gg`,
approve the code, then type `yes` here. Answer any later question as it suggests.

**Expect:**

- `verified release 0.1.0 …, signed by key 2D44DC0FC8A4922B`;
- the line about "Background Items Added", and a macOS notification **Background Items Added**
  (screenshot it: what does it name, "tmux", "lem", "a.out", or something else?);
- the enrollment completes, the agent is started and healthy, and the text that macOS has no linger
  (Lem runs while you are logged in); no error;
- no Gatekeeper dialog, no "cannot be opened" message, nothing to click for the binary itself.

Then:

```zsh
setopt interactivecomments
L=~/.local/bin/lem
{
  $L version
  echo "--- quarantine on what install.sh wrote: $(xattr -lr ~/.local/lib/lem | grep -c com.apple.quarantine)"
  codesign -dvvv ~/.local/lib/lem/0.1.0/lem 2>&1 | grep -E '^(Identifier|CodeDirectory|Signature|TeamIdentifier)'
  codesign --verify --strict ~/.local/lib/lem/0.1.0/lem && echo "codesign --verify: ok"
  spctl --assess --type execute -vv ~/.local/lib/lem/0.1.0/lem
  launchctl list | grep gg.lem
  launchctl print "gui/$(id -u)/gg.lem.agent" | grep -E '^\s*(state|program|pid|last exit code) '
  $L status
} 2>&1 | tee ~/lem-check/report/03-after.txt
```

**Expect:** `lem 0.1.0 (commit …)` and `TEST BUILD`; `quarantine …: 0`;
`flags=0x20002(adhoc,linker-signed)`, `Signature=adhoc`, `TeamIdentifier=not set`, `codesign
--verify: ok`; `spctl` says `rejected` (expected for ad-hoc code; it matters only for quarantined
files); both `gg.lem.tmux` and `gg.lem.agent` with a PID; `lem status` shows both running,
`enrollment: enrolled` with `control plane: https://app.lem.gg`, and the agent's `control channel`
connected. In the dashboard the Mac is online and shows macOS.

## 4. [lemcheck] Login Items, as installed

Open **System Settings > General > Login Items & Extensions** and screenshot the "Allow in the
Background" list. `sfltool dumpbtm` needs `sudo`, which `lemcheck` (a standard account) does
not have, so switch to **your** account for this one read-only command (BTM lists every user's
items):

```zsh
setopt interactivecomments
sudo sfltool dumpbtm 2>&1 | grep -B4 -A14 'gg\.lem' | tee /Users/Shared/lem-check-kit/04-btm.txt
```

Back in `lemcheck`: `cp /Users/Shared/lem-check-kit/04-btm.txt ~/lem-check/report/`.

**Expect:** two entries for `lemcheck`'s uid (one per plist), named after the executable (`tmux`,
`lem`), `Developer Name: (null)`, `Disposition: [enabled, allowed, visible, notified]`. Note what
the pane shows for them (name, icon, "unidentified developer" or not).

## 5. [lemcheck] Gatekeeper: a quarantined copy is blocked

A browser marks what it downloads with `com.apple.quarantine`, and `tar` copies the mark to what it
extracts. This writes the mark Safari writes, then runs the binary.

```zsh
setopt interactivecomments
mkdir ~/lem-check/q && cd ~/lem-check/q
cp ~/lem-check/releases/v0.1.0/lem_0.1.0_darwin_arm64.tar.gz .
xattr -w com.apple.quarantine "0083;$(printf %x "$(date +%s)");Safari;" lem_0.1.0_darwin_arm64.tar.gz
tar -xzf lem_0.1.0_darwin_arm64.tar.gz lem
{ echo "on the extracted lem: $(xattr -p com.apple.quarantine lem 2>&1)"; ./lem version; echo "exit status $?"; } 2>&1 | tee ~/lem-check/report/05-quarantined.txt
```

**Expect:** the attribute is on the extracted `lem`; running it is refused: a dialog such as
"“lem” Not Opened" / "Apple could not verify “lem” is free of malware" (screenshot it, and press
**Done**, not "Move to Bin"), and the shell shows `killed` or a non-zero exit status. Then the
documented way out:

```zsh
setopt interactivecomments
cd ~/lem-check/q
{ xattr -d com.apple.quarantine lem; ./lem version; echo "exit status $?"; } 2>&1 | tee ~/lem-check/report/05-cleared.txt
```

**Expect:** `lem 0.1.0 …` and `exit status 0`. (If the first run was **not** blocked, that is a
finding: write it down.)

## 6. [lemcheck] A terminal from another device; Files and Folders

On the **other device**, at `https://app.lem.gg`, open this Mac and **Create terminal**. In it:

```zsh
echo "hello from $(hostname) as $(id -un)"; uname -a
ls ~/Documents | head -n 3; echo "Documents: $?"
ls ~/Desktop | head -n 3; echo "Desktop: $?"
ls ~/Downloads | head -n 3; echo "Downloads: $?"
```

It should say `as lemcheck`. Watch **the Mac's screen** (switch to `lemcheck` if you are in your
own account): macOS may ask whether "tmux" (or another name) may access files in the Documents
folder. Screenshot it, note the name it gives, and answer **Don't Allow** the first time.

**Expect** one of: a dialog on the Mac and `Operation not permitted` in the browser; or the listing
with no dialog. Note which, per folder. Then repeat the `ls ~/Documents` line: is it asked again?

Now open **System Settings > Privacy & Security > Files and Folders** and **Full Disk Access**,
and screenshot what is listed for Lem (tmux at its Cellar path, `lem`, `bash`, `zsh`?). Turn on
the **Documents** access under **Files and Folders** for whatever was named, and run the `ls
~/Documents` line again: it should list now.

- **Files and Folders** answers are kept per user, in `lemcheck`'s own privacy database: they go
  with the account in step 15.
- **Do not turn on Full Disk Access** for `tmux` to make this pass. Full Disk Access is
  system-wide: a grant to Homebrew's `/opt/homebrew/Cellar/tmux/…/bin/tmux` would apply to every
  tmux session of every account, yours included. If you did turn it on (or macOS shows `tmux`
  there already), note it; step 15 removes it.

Close the browser tab, open the machine again and reopen the terminal: the same shell, with the
lines above still on screen. Write into `~/lem-check/report/06-terminal.txt` what happened, per
folder.

## 7. [lemcheck] An app from another device; Local Network

In tab B:

```zsh
setopt interactivecomments
mkdir ~/lem-check/www && echo "lem check $(date)" >~/lem-check/www/index.html
cd ~/lem-check/www && python3 -m http.server 8000 --bind 127.0.0.1
```

(If `python3` asks to install the developer tools, any program that listens on `127.0.0.1` will do;
note which one you used.) On the **other device**, in this Mac's page, **Publish app**: any name,
**Loopback port** `8000`. Open it: it shows `lem check …`.

Watch the Mac for a **Local Network** question ("… would like to find and connect to devices on
your local network"). Screenshot it: which name does it give, `a.out`, `lem` or other? Answer
**Allow**. If the other device is on the same Wi-Fi as the Mac, also try once with it off the
Wi-Fi (mobile data), and note whether both worked.

Then, in a new tab (leave the server running until step 8 is done):

```zsh
setopt interactivecomments
{ log show --last 20m --predicate 'process == "nehelper" AND eventMessage CONTAINS[c] "local network"' --style compact | tail -n 40; } 2>&1 | tee ~/lem-check/report/07-localnet.txt
```

Open **System Settings > Privacy & Security > Local Network**, and screenshot it: under which
name is Lem listed, and is it on?

## 8. [lemcheck] Update and rollback

From Terminal.app (tab B, after stopping the app server with Control-C). `--from` a directory
written by this checklist, as written: never anything else (see "Read this first").

```zsh
setopt interactivecomments
L=~/.local/bin/lem
{
  $L update --check --from ~/lem-check/releases/v0.2.0
  $L update --from ~/lem-check/releases/v0.2.0; echo "update: exit $?"
  $L status
  launchctl list | grep gg.lem
  echo "quarantine on 0.2.0: $(xattr -lr ~/.local/lib/lem/0.2.0 | grep -c com.apple.quarantine)"
} 2>&1 | tee ~/lem-check/report/08-update.txt
```

**Expect:** `an update is available`; `updated from 0.1.0 to 0.2.0`, exit 0; `lem status` shows
version 0.2.0, previous 0.1.0, both jobs running, the agent connected; the `gg.lem.tmux` PID is
the one from step 3 (the terminal server was not restarted); `quarantine …: 0`. In the browser,
the terminal of step 6 is still there with its lines, and the dashboard shows the Mac online.

**Watch for**: a new "Background Items Added" notification, and the Local Network question again
(the binary changed, so macOS may treat it as new, ADR-0008 §6.11). Note both.

```zsh
setopt interactivecomments
L=~/.local/bin/lem
{ $L update --rollback; echo "rollback: exit $?"; $L status; } 2>&1 | tee ~/lem-check/report/08-rollback.txt
```

**Expect:** `rolled back from 0.2.0 to 0.1.0`, exit 0, the agent connected again, the terminal still
there.

## 9. [lemcheck] Turning Lem off in Login Items

In **System Settings > General > Login Items & Extensions**, turn **off** the entry for `lem` (the
agent; leave `tmux` on). Then:

```zsh
setopt interactivecomments
L=~/.local/bin/lem
{
  echo "--- print-disabled"; launchctl print-disabled "gui/$(id -u)" | grep gg.lem
  echo "--- list"; launchctl list | grep gg.lem
  echo "--- status"; $L status
  echo "--- an update while it is off"; $L update --from ~/lem-check/releases/v0.2.0; echo "update: exit $?"
  echo "--- after"; launchctl list | grep gg.lem; $L status
} 2>&1 | tee ~/lem-check/report/09-off.txt
```

**Expect** (what phase 2 assumed and could not observe): `print-disabled` lists
`"gg.lem.agent" => disabled`; whether the running agent was stopped by the toggle (note it); the
update fails its start, says the job is turned off in Login Items and how to turn it on, and rolls
back to 0.1.0. Record the exact words.

Turn `lem` back **on** in Login Items, then:

```zsh
setopt interactivecomments
L=~/.local/bin/lem
{
  launchctl print-disabled "gui/$(id -u)" | grep gg.lem
  launchctl list | grep gg.lem
  $L update --from ~/lem-check/releases/v0.2.0; echo "update: exit $?"
  $L status
} 2>&1 | tee ~/lem-check/report/09-on.txt
```

**Expect:** `=> enabled` (or no line); the update to 0.2.0 now succeeds and the agent is connected.
If `gg.lem.agent` is not loaded and the update fails, run
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/gg.lem.agent.plist` and note that it was
needed.

## 10. [lemcheck] Log out and in

```zsh
setopt interactivecomments
{ date; launchctl list | grep gg.lem; } 2>&1 | tee ~/lem-check/report/10-before.txt
```

Log `lemcheck` out (Apple menu > Log Out lemcheck…); your own session stays. On the other device,
the Mac goes offline in the dashboard within a minute or so. Log in as `lemcheck` again (the
release server of tab A ended with the logout; it is not needed until step 13's report). Open
Terminal.app:

```zsh
setopt interactivecomments
L=~/.local/bin/lem
{ date; launchctl list | grep gg.lem; $L status; tail -n 20 ~/.local/state/lem/agent.log; } 2>&1 | tee ~/lem-check/report/10-after.txt
```

**Expect:** both jobs running again with **new** PIDs, with nothing typed; the Mac online in the
dashboard; the terminal of step 6 is **gone** (logout ends the terminal server, ADR-0008 §6.3).
Note any notification at login, and whether Login Items still lists both entries.

## 11. [lemcheck] Reboot (and FileVault)

This restarts the whole Mac: save your own account's work first.

```zsh
setopt interactivecomments
{ date; sysctl -n kern.bootsessionuuid; fdesetup status; ls -l ~/.local/lib/lem/run/; } 2>&1 | tee ~/lem-check/report/11-before.txt
```

Restart the Mac (Apple menu > Restart). With FileVault on, the Mac first asks to unlock the disk:
an account created with `sysadminctl` may not be able to; unlock it with yours, then log in as
`lemcheck` at the login window. **Before** `lemcheck` logs in, look at the dashboard on the other
device: the Mac stays **offline** until `lemcheck` logs in (expected: Lem runs only in its user's
login session; your own login does not start it). Note how long after `lemcheck`'s login it shows
online. Then:

```zsh
setopt interactivecomments
L=~/.local/bin/lem
{
  date; sysctl -n kern.bootsessionuuid; ls -l ~/.local/lib/lem/run/
  launchctl list | grep gg.lem; $L status
  tail -n 30 ~/.local/state/lem/agent.log
} 2>&1 | tee ~/lem-check/report/11-after.txt
```

**Expect:** a different `kern.bootsessionuuid`; `run/tmux.sock` is a socket again (the one left
by the old boot was replaced); both jobs running; the agent connected; its log shows a clean
start, no error about the socket. In the browser, **Create terminal** works.

## 12. [lemcheck] A revoked agent under launchd

On the other device, open this Mac and **Remove machine** (this revokes it). Then on the Mac, for
about two minutes:

```zsh
setopt interactivecomments
L=~/.local/bin/lem
{
  for i in 1 2 3 4; do date; launchctl list | grep gg.lem; sleep 30; done
  $L status
  tail -n 20 ~/.local/state/lem/agent.log
  ls -l ~/.local/state/lem/
} 2>&1 | tee ~/lem-check/report/12-revoked.txt
```

**Expect:** `gg.lem.agent` without a PID and last status `3`, respawned by launchd about every
30 seconds (ADR-0008 §12 Q4: is that noise acceptable?); `lem status` shows `gg.lem.agent:
loaded, not running (last exit status 3)` and `REMOVED by its owner`; the state directory holds a
`revoked` file. Note anything macOS showed (a notification, a crash report dialog).

## 13. [lemcheck] Uninstall typed in a Lem terminal

Open a pane of Lem's own terminal server from Terminal.app, and type the uninstall there, as a user
would in a browser terminal:

```zsh
tmux -S ~/.local/lib/lem/run/tmux.sock new-session -s check
```

In that pane:

```zsh
~/.local/bin/lem uninstall --yes
```

**Expect:** it says the uninstall continues outside this terminal, detached, and prints a
`tail -f ~/Library/Logs/lem-uninstall-….log` line; then the pane (and the tmux client) ends.
Back in Terminal.app:

```zsh
setopt interactivecomments
{
  sleep 5; tail -n 15 ~/Library/Logs/lem-uninstall-*.log
  echo "--- jobs"; launchctl list | grep gg.lem
  echo "--- plists"; ls ~/Library/LaunchAgents | grep gg.lem
  echo "--- lib"; ls ~/.local/lib/lem 2>&1; ls -l ~/.local/bin/lem 2>&1
  echo "--- state (kept)"; ls ~/.local/state/lem
} 2>&1 | tee ~/lem-check/report/13-uninstall.txt
```

**Expect:** the log ends with `Lem is uninstalled`; no jobs, no plists, no `~/.local/lib/lem`, no
`~/.local/bin/lem`; the state directory is still there. Screenshot the Login Items pane now. (Its
entries after a later login are one of the open questions, ADR-0008 §6.7. Step 15 looks at what
BTM keeps once the account is gone.)

## 14. [lemcheck] Pack the report, then log out

```zsh
setopt interactivecomments
cd ~/lem-check && cp server.log report/ 2>/dev/null; cp ~/Library/Logs/lem-*.log report/ 2>/dev/null
cp ~/Desktop/*.png report/ 2>/dev/null
tar -czf /Users/Shared/lem-check-report.tgz -C ~/lem-check report && ls -l /Users/Shared/lem-check-report.tgz
```

Log `lemcheck` out. Everything else of it goes with the account in step 15.

## 15. [you] Delete the account, revoke system-wide grants, check for residue

1. **Full Disk Access is system-wide.** Open **System Settings > Privacy & Security > Full Disk
   Access**. If `tmux` (or `lem`, `bash`, `zsh`) was added during these checks, select it and
   remove it with **−**. (Files and Folders and Local Network answers were `lemcheck`'s own.)
2. Delete the account and its home folder (deleting it also removes its Login Items, logs,
   LaunchAgents and privacy answers):

   ```zsh
   setopt interactivecomments
   sudo sysadminctl -deleteUser lemcheck
   ```

3. Copy the report out (lemcheck owns it and /Users/Shared is sticky, so removing it needs sudo) and remove the kit:

   ```zsh
   setopt interactivecomments
   cp /Users/Shared/lem-check-report.tgz ~/lem-check-report.tgz && sudo rm /Users/Shared/lem-check-report.tgz
   rm -r /Users/Shared/lem-check-kit
   ```

4. The residue check. **Every line must say "No such file or directory", "no such user" or `0`**:

   ```zsh
   setopt interactivecomments
   id lemcheck
   ls -d /Users/lemcheck /Users/Shared/lem-check-kit /Users/Shared/lem-check-report.tgz
   ls -d ~/.local/lib/lem ~/.local/bin/lem ~/.local/state/lem ~/.config/lem ~/Library/LaunchAgents/gg.lem.* ~/Library/Logs/lem-*
   sudo sfltool dumpbtm | grep -c 'gg\.lem'
   ```

   The third line checks that nothing of Lem reached **your** account. If the BTM count is not 0,
   macOS kept the deleted user's background items: note the count and send the `grep -B4 -A14`
   lines; that is a finding for ADR-0008 §6.7, not something to fix by `sfltool resetbtm` (which
   resets every app's items, for every user).

5. In the dashboard, the removed machine stays listed as removed.

## Bail-out

Run this whenever a step fails badly, you stop early, or anything looks wrong, before anything
else. Skip the parts that do not apply.

1. **Dashboard** (other device): open the Mac, **Remove machine**. The test build then cannot
   connect any more.
2. **[lemcheck]**, in Terminal.app (not a Lem terminal):

   ```zsh
   setopt interactivecomments
   ~/.local/bin/lem uninstall --yes; launchctl list | grep gg.lem; ls ~/Library/LaunchAgents | grep gg.lem
   ```

   Nothing should be listed. Log `lemcheck` out.
3. **[you]**: step 15 (Full Disk Access, delete the account, remove the kit, the residue check).

## What to send back

`~/lem-check-report.tgz` and any screenshots, plus a few lines on:

1. the commit and run of step 1 (`report/01-kit.txt`);
2. the text of each dialog and notification: Background Items Added (3, 8), Gatekeeper (5),
   Files and Folders (6), Local Network (7, 8): which name each gave, and whether 8 asked again;
3. per step, "as expected" or what differed; and the residue check's output (15).

Then `rm ~/lem-check-report.tgz`.

The findings go into `docs/adr/0008-implementation-notes.md` ("Owner's checks on a real Mac"), and
each [A] they settle in ADR-0008 becomes a verified mark. The gate opens only after that.
