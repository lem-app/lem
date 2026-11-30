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
over HTTPS on `127.0.0.1` from your Mac. Their `lem version` says `TEST BUILD`: that is expected.
Never pass them on. The production release key is not used, and nothing is published.

They install Lem into your own account and enrol the Mac to `https://app.lem.gg` with your own
sign-in. Step 14 removes all of it again.

## What each step settles

| Step | Settles | ADR-0008 |
|---|---|---|
| 3, 4 | `curl \| sh` writes no quarantine; the ad-hoc binary runs with SIP on; the "Background Items Added" notice; a real sign-in and enrollment | §3.3, §6.11 |
| 5 | a quarantined (browser-downloaded) binary is blocked, and `xattr -d` is the way out | §3.3, P1.10 |
| 6 | a terminal from another device; TCC (Files and Folders, Full Disk Access) for a pane reading `~/Documents` | §6.5, P1.10 |
| 7 | an app from another device; the Local Network question, its wording ("a.out" or "lem") | §6.11, Q9, P1.10 |
| 8 | update and rollback on a real login session; whether the Local Network question returns | §6.7, §6.11 |
| 9 | Login Items: what it lists; a job turned off there shows in `launchctl print-disabled`; the error `lem` gives then | §6.11, phase 2 N4 |
| 10 | logout and login: both jobs come back, terminals do not | §6.3, P1.10 |
| 11 | reboot, FileVault: down until someone logs in; `kern.bootsessionuuid` changes; the stale socket is replaced | §6.3, P1.10 |
| 12 | a revoked agent under launchd (Q4: how noisy is the respawn) | §6.7, Q4 |
| 13 | `lem uninstall` typed in a Lem terminal (the detached re-run); what Login Items keeps after it | §6.7, phase 2 |

## How to run it

- Use **Terminal.app**, not a Lem terminal, unless a step says otherwise. Two tabs: **A** runs
  the release server, **B** runs everything else.
- The blocks are zsh, macOS's default shell. Paste them a block at a time. Step 0 turns on
  comments, so that the `#` lines can be pasted too.
- Every block writes what it prints into `~/lem-check/report/`. At the end, step 15 packs that
  directory; send it with your screenshots.
- Take a **screenshot of every macOS dialog or notification** (Shift-Command-5), and note what you
  answered. Name them after the step: `07-local-network.png`.
- If a result differs from "Expect", carry on unless the step says stop, and write one line on it
  in `~/lem-check/report/notes.txt`.

## 0. Before you start

You need an Apple-silicon Mac on macOS 15 or later, Homebrew, and a second device with a browser
(a phone will do). Lem must not be installed on this Mac yet.

```zsh
setopt interactivecomments
mkdir -p ~/lem-check/report && cd ~/lem-check
brew install tmux minisign gh
gh auth status || gh auth login
{
  sw_vers; uname -m; sysctl -n machdep.cpu.brand_string
  echo "tmux: $(command -v tmux) $(tmux -V)"; echo "minisign: $(minisign -v)"
  csrutil status; fdesetup status; spctl --status
  echo "auto login user: $(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>&1)"
  ls -d ~/.local/lib/lem ~/.local/state/lem ~/Library/LaunchAgents/gg.lem.* 2>&1
  launchctl list | grep gg.lem
} 2>&1 | tee report/00-mac.txt
```

**Expect:** `arm64`; macOS 15 or later; `System Integrity Protection status: enabled`; the `ls`
says `No such file or directory` three times, and `launchctl list` prints nothing. **Stop** if
Lem is already installed here.

## 1. Fetch the test releases

Run the `macOS installer` workflow on the branch under test, wait for it, and download the test
releases with `gh` (nothing that downloads with `gh` or `curl` is quarantined).

```zsh
cd ~/lem-check
BRANCH=feat/macos-phase3
gh workflow run macos-installer.yml --repo lem-app/lem --ref "$BRANCH"
sleep 15
RUN="$(gh run list --repo lem-app/lem --workflow macos-installer.yml --branch "$BRANCH" --event workflow_dispatch --limit 1 --json databaseId --jq '.[0].databaseId')"
echo "run $RUN"
gh run watch "$RUN" --repo lem-app/lem --exit-status
gh run download "$RUN" --repo lem-app/lem -n "macos-test-releases-$RUN-1" -D ~/lem-check/releases
{
  gh run view "$RUN" --repo lem-app/lem --json headSha,headBranch,conclusion,url
  ls -l releases releases/v0.1.0 releases/v0.2.0
  echo "quarantine attributes: $(xattr -lr releases | grep -c com.apple.quarantine)"
} 2>&1 | tee report/01-kit.txt
```

**Expect:** the run succeeds (all three jobs); `v0.1.0/` and `v0.2.0/` each hold `install.sh`,
`install.sh.minisig`, `lem-release.txt`, `lem-release.txt.minisig` and three tarballs, one of them
`lem_…_darwin_arm64.tar.gz`; `fixture-darwin-arm64` is there; `quarantine attributes: 0`.
The artifact is kept 3 days: run this step again if it has expired.

## 2. Start the release server (tab A)

```zsh
cd ~/lem-check
install -m 0755 releases/fixture-darwin-arm64 ./fixture
mkdir -p tls && ./fixture gen-cert -dir tls
./fixture serve -root releases -addr 127.0.0.1:8443 -cert tls/server.crt -key tls/server.key -log server.log
```

**Expect:** it keeps running and prints nothing alarming. It listens on `127.0.0.1` only. If
macOS asks whether `fixture` may accept incoming network connections, answer **Deny** and note
it. Leave tab A open until step 14.

## 3. Install with `curl | sh`, enrolled to app.lem.gg (tab B)

`CURL_CA_BUNDLE` makes `curl` (and so `install.sh`) trust the server's test CA; nothing is added
to your keychain. Run this at the terminal, not piped from a file: it asks you questions.

```zsh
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
  (Lem runs while you are logged in); exit without an error;
- no Gatekeeper dialog, no "cannot be opened" message, nothing to click for the binary itself.

Then:

```zsh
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
} 2>&1 | tee report/03-after.txt
```

**Expect:** `lem 0.1.0 (commit …)` and `TEST BUILD`; `quarantine …: 0`; `flags=0x20002(adhoc,linker-signed)`,
`Signature=adhoc`, `TeamIdentifier=not set`, `codesign --verify: ok`; `spctl` says `rejected`
(that is expected for ad-hoc code and matters only for quarantined files); both `gg.lem.tmux` and
`gg.lem.agent` with a PID; `lem status` shows both running, `enrollment: enrolled` with
`control plane: https://app.lem.gg`, and the agent's `control channel` connected. In the
dashboard the Mac is online and shows macOS.

## 4. Login Items, as installed

Open **System Settings > General > Login Items & Extensions** and screenshot the "Allow in the
Background" list. Then:

```zsh
sudo sfltool dumpbtm 2>&1 | grep -B4 -A14 'gg\.lem' | tee ~/lem-check/report/04-btm.txt
```

**Expect:** two entries (one per plist), named after the executable (`tmux`, `lem`), `Developer
Name: (null)`, `Disposition: [enabled, allowed, visible, notified]`. Note what the pane shows for
them (name, icon, "unidentified developer" or not).

## 5. Gatekeeper: a quarantined copy is blocked

A browser marks what it downloads with `com.apple.quarantine`, and `tar` copies the mark to what it
extracts. This writes the mark Safari writes, then runs the binary.

```zsh
mkdir -p ~/lem-check/q && cd ~/lem-check/q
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
cd ~/lem-check/q
{ xattr -d com.apple.quarantine lem; ./lem version; echo "exit status $?"; } 2>&1 | tee ~/lem-check/report/05-cleared.txt
```

**Expect:** `lem 0.1.0 …` and `exit status 0`. (If the first run was **not** blocked, that is a
finding: write it down.)

## 6. A terminal from another device; Files and Folders

On the **other device**, at `https://app.lem.gg`, open this Mac and **Create terminal**. In it:

```zsh
echo "hello from $(hostname) as $(id -un)"; uname -a
ls ~/Documents | head -n 3; echo "Documents: $?"
ls ~/Desktop | head -n 3; echo "Desktop: $?"
ls ~/Downloads | head -n 3; echo "Downloads: $?"
```

Watch **the Mac's screen** while you do: macOS may ask whether "tmux" (or another name) may
access files in your Documents folder. Screenshot it, note the name it gives, and answer
**Don't Allow** the first time.

**Expect** one of: a dialog on the Mac and `Operation not permitted` in the browser; or the listing
with no dialog. Note which, per folder. Then repeat the `ls ~/Documents` line: is it asked again?
Now open **System Settings > Privacy & Security > Files and Folders** and **Full Disk Access**,
and screenshot what Lem added there (tmux at its Cellar path, `lem`, `bash`, `zsh`?). Turn the
Documents access on for whatever was named, and run the `ls ~/Documents` line again: it should
list now.

Close the browser tab, open the machine again and reopen the terminal: the same shell, with the
lines above still on screen.

Write into `~/lem-check/report/06-terminal.txt` (on the Mac) what happened, per folder.

## 7. An app from another device; Local Network

In tab B:

```zsh
mkdir -p ~/lem-check/www && echo "lem check $(date)" >~/lem-check/www/index.html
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
{ log show --last 20m --predicate 'process == "nehelper" AND eventMessage CONTAINS[c] "local network"' --style compact | tail -n 40; } 2>&1 | tee ~/lem-check/report/07-localnet.txt
```

Open **System Settings > Privacy & Security > Local Network**, and screenshot it: under which
name is Lem listed, and is it on?

## 8. Update and rollback

From Terminal.app (tab B, after stopping the app server with Control-C):

```zsh
L=~/.local/bin/lem
cd ~/lem-check
{
  $L update --check --from ~/lem-check/releases/v0.2.0
  $L update --from ~/lem-check/releases/v0.2.0; echo "update: exit $?"
  $L status
  launchctl list | grep gg.lem
  echo "quarantine on 0.2.0: $(xattr -lr ~/.local/lib/lem/0.2.0 | grep -c com.apple.quarantine)"
} 2>&1 | tee report/08-update.txt
```

**Expect:** `an update is available`; `updated from 0.1.0 to 0.2.0`, exit 0; `lem status` shows
version 0.2.0, previous 0.1.0, both jobs running, the agent connected; the `gg.lem.tmux` PID is
the one from step 3 (the terminal server was not restarted); `quarantine …: 0`. In the browser,
the terminal of step 6 is still there with its lines, and the dashboard shows the Mac online.

**Watch for**: a new "Background Items Added" notification, and the Local Network question again
(the binary changed, so macOS may treat it as new, ADR-0008 §6.11). Note both.

```zsh
L=~/.local/bin/lem
{ $L update --rollback; echo "rollback: exit $?"; $L status; } 2>&1 | tee ~/lem-check/report/08-rollback.txt
```

**Expect:** `rolled back from 0.2.0 to 0.1.0`, exit 0, the agent connected again, the terminal still
there.

## 9. Turning Lem off in Login Items

In **System Settings > General > Login Items & Extensions**, turn **off** the entry for `lem` (the
agent; leave `tmux` on). Then:

```zsh
L=~/.local/bin/lem
{
  echo "--- print-disabled"; launchctl print-disabled "gui/$(id -u)" | grep gg.lem
  echo "--- list"; launchctl list | grep gg.lem
  echo "--- status"; $L status
  echo "--- an update while it is off"; $L update --from ~/lem-check/releases/v0.2.0; echo "update: exit $?"
  echo "--- after"; launchctl list | grep gg.lem; $L status
} 2>&1 | tee ~/lem-check/report/09-off.txt
```

**Expect** (this is what phase 2 assumed and could not observe): `print-disabled` lists
`"gg.lem.agent" => disabled`; whether the running agent was stopped by the toggle (note it); the
update fails its start, says the job is turned off in Login Items and how to turn it on, and rolls
back to 0.1.0. Record the exact words.

Turn `lem` back **on** in Login Items, then:

```zsh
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

## 10. Log out and in

```zsh
{ date; launchctl list | grep gg.lem; } 2>&1 | tee ~/lem-check/report/10-before.txt
```

Log out (Apple menu > Log Out). On the other device, the Mac goes offline in the dashboard within
a minute or so. Log in again, open Terminal.app:

```zsh
L=~/.local/bin/lem
{ date; launchctl list | grep gg.lem; $L status; tail -n 20 ~/.local/state/lem/agent.log; } 2>&1 | tee ~/lem-check/report/10-after.txt
```

**Expect:** both jobs running again with **new** PIDs, with nothing typed; the Mac online in the
dashboard; the terminal of step 6 is **gone** (logout ends the terminal server, ADR-0008 §6.3).
Note any notification at login, and whether Login Items still lists both entries.

## 11. Reboot (and FileVault)

```zsh
{ date; sysctl -n kern.bootsessionuuid; fdesetup status; ls -l ~/.local/lib/lem/run/; } 2>&1 | tee ~/lem-check/report/11-before.txt
```

Restart the Mac (Apple menu > Restart). **Before you log in**, look at the dashboard on the other
device: with FileVault on, or without automatic login, the Mac stays **offline** until someone
logs in (expected: Lem runs only in a login session). Note how long after your login it shows
online. Then:

```zsh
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

## 12. A revoked agent under launchd

On the other device, open this Mac and **Remove machine** (this revokes it; the Mac will need a
new enrollment, which step 14's cleanup makes possible). Then on the Mac, for about two minutes:

```zsh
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
`revoked` file. Note anything macOS showed (a notification, a crash report
dialog).

## 13. Uninstall typed in a Lem terminal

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
{
  sleep 5; tail -n 15 ~/Library/Logs/lem-uninstall-*.log
  echo "--- jobs"; launchctl list | grep gg.lem
  echo "--- plists"; ls ~/Library/LaunchAgents | grep gg.lem
  echo "--- lib"; ls ~/.local/lib/lem 2>&1; ls -l ~/.local/bin/lem 2>&1
  echo "--- state (kept)"; ls ~/.local/state/lem
  echo "--- BTM right after"; sudo sfltool dumpbtm 2>&1 | grep -c 'gg\.lem'
} 2>&1 | tee ~/lem-check/report/13-uninstall.txt
```

**Expect:** the log ends with `Lem is uninstalled`; no jobs, no plists, no `~/.local/lib/lem`, no
`~/.local/bin/lem`; the state directory is still there. Login Items: screenshot the pane now, then
log out and in once more and screenshot it again; run
`sudo sfltool dumpbtm 2>&1 | grep -c 'gg\.lem' | tee ~/lem-check/report/13-btm-after-login.txt`.
Whether the entries go at the next login is one of the open questions (ADR-0008 §6.7).

## 14. Clean up

Tab A: stop the server with Control-C. Then:

```zsh
rm -rf ~/.local/state/lem
rmdir ~/.local/state ~/.local/lib ~/.local/bin ~/.local 2>/dev/null
ls ~/Library/Logs/lem-*.log
```

The state directory held the test enrollment's identity and its `revoked` marker; removing it
lets a later real install enrol this Mac afresh. In the dashboard the removed machine stays
listed as removed. Remove the Files and Folders, Full Disk Access and Local Network entries of
steps 6 and 7 if you like (System Settings > Privacy & Security). Do **not** run
`sfltool resetbtm`: it resets every app's background items, not only Lem's.

## 15. What to send back

```zsh
cd ~/lem-check && cp server.log report/ 2>/dev/null; cp ~/Library/Logs/lem-*.log report/ 2>/dev/null
tar -czf ~/lem-check-report.tgz -C ~/lem-check report && ls -l ~/lem-check-report.tgz
```

Send `~/lem-check-report.tgz` and the screenshots (named by step), plus a few lines on:

1. the run ID and commit of step 1 (`report/01-kit.txt`);
2. the text of each dialog and notification: Background Items Added (3, 8), Gatekeeper (5),
   Files and Folders (6), Local Network (7, 8): which name each gave, and whether 8 asked again;
3. per step, "as expected" or what differed.

Then `rm -rf ~/lem-check ~/lem-check-report.tgz`.

The findings go into `docs/adr/0008-implementation-notes.md` ("Owner's checks on a real Mac"), and
each [A] they settle in ADR-0008 becomes a verified mark. The gate opens only after that.
