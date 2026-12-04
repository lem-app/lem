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

- run steps 3 to 13a in one sitting, and do not leave the test build installed overnight;
- never run `lem update`, `install.sh` or `curl … | sh` in `lemcheck` except exactly as written here;
- **if anything goes wrong, or you stop early, run the [bail-out](#bail-out) section** before
  anything else. It removes the machine in the dashboard, uninstalls, and deletes the account.

## What each step settles

| Step | Settles | ADR-0008 |
|---|---|---|
| 3, 4 | `curl \| sh` writes no quarantine; the ad-hoc binary runs with SIP on; the "App Background Activity" notice ("Background Items Added" before macOS 26); the Local Network question, its wording ("a.out" or "lem"); a real sign-in and enrollment | §3.3, §6.11, Q9 |
| 5 | a quarantined (browser-downloaded) binary: what runs it from zsh and from Finder, and `xattr -d` as the way out | §3.3, P1.10 |
| 6 | a terminal from another device; TCC (Files and Folders, Full Disk Access) for a pane reading `~/Documents` | §6.5, P1.10 |
| 7 | an app from another device; no second Local Network question | §6.11, Q9, P1.10 |
| 8 | update and rollback in a real login session; whether the Local Network question returns | §6.7, §6.11 |
| 9 | Login Items: turning `lem` off there stops the engine, and `lem update` then leaves it off and says how to turn it on (F7); turning it on starts it; how the toggle shows (BTM's Disposition, not `launchctl print-disabled`) | §6.11, phase 2 N4 |
| 10 | logout and login: both jobs come back, terminals do not | §6.3, P1.10 |
| 11 | reboot, FileVault: down until someone logs in; `kern.bootsessionuuid` changes; the stale socket is replaced | §6.3, P1.10 |
| 12 | a revoked engine with an attached terminal exits (F8) and boots its job out, no respawn (Q4, F9) | §6.7, Q4 |
| 13 | `lem uninstall` typed in a Lem terminal (the detached re-run); what Login Items keeps after it | §6.7, phase 2 |
| 13a | the published v0.1.3 (job `gg.lem.agent`) upgraded from a Lem terminal: the old job booted out, one engine, the terminal kept, the expected end before the control plane is on v0.1.4, the notification and Login Items for the new job (delete after v0.2) | ADR-0005 §6.9 |

## How to run it

- Every step says which account it runs in: **[you]** (your own, an administrator) or
  **[lemcheck]**. Use **Terminal.app**, not a Lem terminal, unless a step says otherwise. In
  `lemcheck`, two tabs: **A** runs the release server, **B** everything else.
- The blocks are zsh, macOS's default shell. Paste them a block at a time. Each block starts with
  `setopt interactivecomments`, so that its `#` lines can be pasted too. In zsh a glob that
  matches nothing aborts the whole command, so the blocks avoid bare globs.
- Every `lemcheck` block that runs `lem` or `tmux` starts with `export PATH=/opt/homebrew/bin:$PATH`:
  a new Terminal window in `lemcheck` does not have Homebrew on its PATH, and `lem update` then
  refuses with `tmux is not installed`.
- `log show` is not permitted for a standard user: log queries run in **your** account.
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

The kit's test server (`fixture`, step 2) runs only where the marker `/etc/lem-installer-test`
exists, as in the installer's test image. Create it; step 15 removes it. Only the fixture and the
test scripts read it: `lem` and `install.sh` do not.

```zsh
setopt interactivecomments
ls -l /etc/lem-installer-test 2>&1
printf 'boot %s\nmanual-checks %s\n' "$(sysctl -n kern.bootsessionuuid)" "$(date -u +%FT%TZ)" | sudo tee /etc/lem-installer-test
ls -l /etc/lem-installer-test
```

**Expect:** `No such file or directory` first, then a root-owned `-rw-r--r--` file.

Turn on fast user switching if it is off: **System Settings > Control Center > Fast User
Switching > Show in Menu Bar**.

## 1. [you] Fetch the test releases of the commit under test

Pin the commit first, then find **that commit's** run (not "the latest"), and download its kit by
run ID into a new shared directory.

```zsh
setopt interactivecomments
BRANCH=main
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
decline Apple Account, iCloud, Siri and analytics.

First open **System Settings > Privacy & Security > Developer Tools**. If **Terminal** is listed
and on (it can be, even in a new standard account), turn it off and note that it was on: with it
on, nothing Terminal starts is assessed by Gatekeeper (step 5). Then open Terminal.app (quit it
with Command-Q first if it was open, so the change applies):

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
  ls -l /etc/lem-installer-test
  ls -d ~/.local ~/.config 2>&1; ls ~/Library/LaunchAgents 2>/dev/null | grep gg.lem
  launchctl list | grep gg.lem
} 2>&1 | tee report/00-mac.txt
install -m 0755 releases/fixture-darwin-arm64 ./fixture
mkdir tls && ./fixture gen-cert -dir tls
./fixture serve -root releases -addr 127.0.0.1:8443 -cert tls/server.crt -key tls/server.key -log server.log
```

**Expect:** `uid=…(lemcheck)`; `arm64`; macOS 15 or later; `System Integrity Protection status:
enabled`; the marker of step 0; no `~/.local`, `~/.config` or `gg.lem` line; then the server keeps
running. It listens on `127.0.0.1` only. If macOS asks whether `fixture` may accept incoming
network connections, answer **Deny** and note it. Only step 3 needs the server; leave tab A open
until step 14 for its log, but nothing after step 3 depends on it.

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
- the line about "App Background Activity", and a macOS notification. On macOS 26: **App
  Background Activity** — "“lem” can run in the background. You can manage background activity in
  Login Items & Extensions." (macOS 15: **Background Items Added**). Screenshot it: what does it
  name, "tmux", "lem", "a.out", or something else? (macOS 26.3: one, for `lem`; none for `tmux`.);
- the **Local Network** question ("… would like to find and connect to devices on your local
  network") when the engine first starts, during the install, not at the first app. Screenshot it,
  note the name it gives (`a.out`, `lem` or other), and answer **Allow** (macOS 26.3: "lem");
- the enrollment completes, the engine is started and healthy, and the text that macOS has no linger
  (Lem runs while you are logged in); no error;
- no Gatekeeper dialog, no "cannot be opened" message, nothing to click for the binary itself.

Then:

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
L=~/.local/bin/lem
{
  $L version
  echo "--- quarantine on what install.sh wrote: $(xattr -lr ~/.local/lib/lem 2>/dev/null | grep -c com.apple.quarantine)"
  codesign -dvvv ~/.local/lib/lem/0.1.0/lem 2>&1 | grep -E '^(Identifier|CodeDirectory|Signature|TeamIdentifier)'
  codesign --verify --strict ~/.local/lib/lem/0.1.0/lem && echo "codesign --verify: ok"
  spctl --assess --type execute -vv ~/.local/lib/lem/0.1.0/lem
  launchctl list | grep gg.lem
  launchctl print "gui/$(id -u)/gg.lem.engine" | grep -E '^\s*(state|program|pid|last exit code) '
  $L status
} 2>&1 | tee ~/lem-check/report/03-after.txt
```

**Expect:** `lem 0.1.0 (commit …)` and `TEST BUILD`; `quarantine …: 0`;
`flags=0x20002(adhoc,linker-signed)`, `Signature=adhoc`, `TeamIdentifier=not set`, `codesign
--verify: ok`; `spctl` says `rejected` (expected for ad-hoc code; it matters only for quarantined
files); both `gg.lem.tmux` and `gg.lem.engine` with a PID; `lem status` shows both running,
`enrollment: enrolled` with `control plane: https://app.lem.gg`, and the engine's `control channel`
connected. In the dashboard the Mac is online and shows macOS.

## 4. [lemcheck] Login Items, as installed

Open **System Settings > General > Login Items & Extensions** and screenshot the "App Background
Activity" list ("Allow in the Background" before macOS 26). `sfltool dumpbtm` needs `sudo`, which `lemcheck` (a standard account) does
not have, so switch to **your** account for this one read-only command (BTM lists every user's
items):

```zsh
setopt interactivecomments
sudo sfltool dumpbtm 2>&1 | grep -B4 -A14 'gg\.lem' | tee /Users/Shared/lem-check-kit/04-btm.txt
```

Back in `lemcheck`: `cp /Users/Shared/lem-check-kit/04-btm.txt ~/lem-check/report/`.

**Expect:** two entries for `lemcheck`'s uid (one per plist), named after the executable (`tmux`,
`lem`), `Developer Name: (null)`, `Disposition: [enabled, allowed, notified]` (macOS 26.3; the
macOS 15 runners also showed `visible`). Note what the pane shows for them (name, icon,
"unidentified developer" or not).

## 5. [lemcheck] Gatekeeper: a quarantined copy, from zsh and from Finder

A browser marks what it downloads with `com.apple.quarantine`, and `tar` copies the mark to what it
extracts. This writes the mark Safari writes, then runs the binary. Two conditions, or the result
says nothing: **Terminal is off** under Privacy & Security > Developer Tools (step 2; if you
changed it since, quit Terminal with Command-Q and reopen it), and the binary's **cdhash has never
run on this Mac** (Gatekeeper remembers code it has assessed): the block re-signs the copy ad hoc
under another identifier, which gives it a fresh cdhash.

```zsh
setopt interactivecomments
mkdir ~/lem-check/q && cd ~/lem-check/q
cp ~/lem-check/releases/v0.1.0/lem_0.1.0_darwin_arm64.tar.gz .
xattr -w com.apple.quarantine "0083;$(printf %x "$(date +%s)");Safari;" lem_0.1.0_darwin_arm64.tar.gz
tar -xzf lem_0.1.0_darwin_arm64.tar.gz lem
codesign -f -s - -i gg.lem.quarantine-test lem
xattr -w com.apple.quarantine "0083;$(printf %x "$(date +%s)");Safari;" lem
{
  echo "on the extracted lem: $(xattr -p com.apple.quarantine lem 2>&1)"
  codesign -dvvv lem 2>&1 | grep -E '^(Identifier|CDHash)='
  ./lem version; echo "exit status $?"
} 2>&1 | tee ~/lem-check/report/05-quarantined.txt
open -R ~/lem-check/q/lem
```

**Expect** (macOS 26.3.1, ADR-0008 implementation notes F1): run **from zsh**, the quarantined
copy is **not** assessed: `lem 0.1.0 …`, `exit status 0`. On another macOS it may be refused
instead (a dialog, `killed` or a non-zero status): note which. Then, in the Finder window that
opened, **double-click `lem`**: it is **blocked**, "“lem” Not Opened. Apple could not verify “lem”
is free of malware …" (screenshot it, and press **Done**, not "Move to Trash"). Then the documented
way out:

```zsh
setopt interactivecomments
cd ~/lem-check/q
{ xattr -d com.apple.quarantine lem; echo "quarantine: $(xattr -p com.apple.quarantine lem 2>&1)"; ./lem version; echo "exit status $?"; } 2>&1 | tee ~/lem-check/report/05-cleared.txt
```

**Expect:** `No such xattr`, `lem 0.1.0 …` and `exit status 0`. Double-click `lem` in Finder again:
no "Not Opened" dialog this time (it opens in a Terminal window). Write in
`notes.txt` what each launch did.

## 6. [lemcheck] A terminal from another device; Files and Folders

First put a file in each folder, so that a listing proves access. In **Finder** (not Terminal,
whose own access is not the question), in `lemcheck`: File > New Folder in each of Documents,
Desktop and Downloads, named `lem-check-marker`.

On the **other device**, at `https://app.lem.gg`, open this Mac, **New terminal**, then **Create terminal**. In it:

```zsh
echo "hello from $(hostname) as $(id -un)"; uname -a
for d in Documents Desktop Downloads; do ls -la ~/$d >/dev/null; echo "$d: $?"; ls ~/$d 2>/dev/null | grep -c lem-check-marker; done
```

It should say `as lemcheck`. Watch **the Mac's screen** (switch to `lemcheck` if you are in your
own account): macOS may ask whether "tmux" (or another name) may access files in a folder.
Screenshot it, note the name it gives, and answer **Don't Allow** the first time.

**Expect** per folder one of: a dialog on the Mac, then `Operation not permitted`, a non-zero
status and `0`; or no dialog, status `0` and `1`. Note which. (macOS 26.3, answered Allow:
"“tmux” would like to access files in your Desktop folder." and the same for Downloads; no
dialog for Documents, readable.) Then repeat the `for` line: is it asked again?

Now open **System Settings > Privacy & Security > Files and Folders** and **Full Disk Access**,
and screenshot what is listed for Lem (tmux at its Cellar path, `lem`, `bash`, `zsh`?). Turn on
access under **Files and Folders** for whatever was named, per folder refused, and run the `for`
line again: every folder should list now.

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
note which one you used.) On the **other device**, in this Mac's page, **Connect app**: any name,
**Loopback port** `8000`, then **Connect and open**: it shows `lem check …`.

**Expect no Local Network question** here: it was asked at install (step 3). If one appears now,
screenshot it, note the name it gives, answer **Allow**, and note that it came here. If the other
device is on the same Wi-Fi as the Mac, also try once with it off the Wi-Fi (mobile data), and
note whether both worked.

Then switch to **your** account (`log show` is not permitted for `lemcheck`):

```zsh
setopt interactivecomments
{ log show --last 2h --predicate 'process == "nehelper" AND eventMessage CONTAINS[c] "local network"' --style compact | tail -n 40; } 2>&1 | tee /Users/Shared/lem-check-kit/07-localnet.txt
```

Back in `lemcheck`: `cp /Users/Shared/lem-check-kit/07-localnet.txt ~/lem-check/report/`. Open
**System Settings > Privacy & Security > Local Network**, and screenshot it: under which name is
Lem listed, and is it on?

## 8. [lemcheck] Update and rollback

From Terminal.app (tab B, after stopping the app server with Control-C). `--from` a directory
written by this checklist, as written: never anything else (see "Read this first").

`lem update` checks the new version's health before it reports: it can take up to a minute, and
the kit's build prints nothing meanwhile (later builds print `checking that version … is healthy
(up to 60 s); do not interrupt`). **Do not press Control-C**: that rolls the update back.

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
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
version 0.2.0, previous 0.1.0, both jobs running, the engine connected; the `gg.lem.tmux` PID is
the one from step 3 (the terminal server was not restarted); `quarantine …: 0`. In the browser,
the terminal of step 6 is still there with its lines, and the dashboard shows the Mac online.

**Watch for**: a new "App Background Activity" notification (macOS 26.3 shows it again on every
update and rollback: a known issue, ADR-0008 implementation notes F3), and the Local Network
question again (the binary changed, so macOS may treat it as new, ADR-0008 §6.11). Note both.

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
L=~/.local/bin/lem
{ $L update --rollback; echo "rollback: exit $?"; $L status; } 2>&1 | tee ~/lem-check/report/08-rollback.txt
```

**Expect:** `rolled back from 0.2.0 to 0.1.0`, exit 0, the engine connected again, the terminal still
there.

To see whether the Local Network question came back, from **your** account:

```zsh
setopt interactivecomments
{ log show --last 30m --predicate 'process == "nehelper" AND eventMessage CONTAINS[c] "local network"' --style compact | tail -n 40; } 2>&1 | tee /Users/Shared/lem-check-kit/08-localnet.txt
```

Back in `lemcheck`: `cp /Users/Shared/lem-check-kit/08-localnet.txt ~/lem-check/report/`.

## 9. [lemcheck] Turning Lem off in Login Items

In **System Settings > General > Login Items & Extensions**, under **App Background Activity**
("Allow in the Background" before macOS 26), turn **off** the entry for `lem` (the engine; leave
`tmux` on). Then, in a Terminal window (the `lem update` in it ends with a health check of up to
a minute; do not interrupt it):

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
L=~/.local/bin/lem
{
  echo "--- print-disabled"; launchctl print-disabled "gui/$(id -u)" | grep gg.lem
  echo "--- list"; launchctl list | grep gg.lem
  echo "--- status"; $L status
  echo "--- an update while it is off"; $L update --from ~/lem-check/releases/v0.2.0; echo "update: exit $?"
  echo "--- after"; launchctl list | grep gg.lem; $L status
} 2>&1 | tee ~/lem-check/report/09-off.txt
```

The toggle shows in BTM, not in `print-disabled` (run of 2026-12-01). While `lem` is off, in
**your own (admin) account**, record its entry:

```zsh
setopt interactivecomments
sudo sfltool dumpbtm | grep -B4 -A14 'gg\.lem\.engine' > ~/lem-check-09-btm-off.txt
grep -i disposition ~/lem-check-09-btm-off.txt
```

**Expect** (owner's checks 2026-12-01, F7): the toggle stopped the engine (no `gg.lem.engine` row in
`launchctl list`; `gg.lem.tmux` still running); `print-disabled` has no `gg.lem` line (the toggle
shows only in BTM: from the admin account, `sudo sfltool dumpbtm | grep -A8 gg.lem.engine` says
`disallowed`). `lem status` says `gg.lem.engine: not loaded: off in Login Items`. The update
**succeeds** (exit 0, "updated from 0.1.0 to 0.2.0"), does **not** start the engine or run a health
check, and says "Lem is turned off in System Settings > General > Login Items & Extensions … starts
when you turn "lem" back on there". After it: still no `gg.lem.engine` row, and Login Items still
shows `lem` off. Note any notification. Record the exact words.

Turn `lem` back **on** in Login Items, then:

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
L=~/.local/bin/lem
{
  launchctl print-disabled "gui/$(id -u)" | grep gg.lem
  launchctl list | grep gg.lem
  $L status
  $L update --rollback; echo "rollback: exit $?"
  $L status
} 2>&1 | tee ~/lem-check/report/09-on.txt
```

**Expect:** turning it on started the engine on 0.2.0 (a `gg.lem.engine` row with a PID; `lem
status` shows version 0.2.0, connected); note whether a notification came. The rollback to 0.1.0
(for step 10) starts and health-checks the engine as in step 8. If turning it on did not load
`gg.lem.engine`, note it, and log out and in before the rollback.

## 10. [lemcheck] Log out and in

```zsh
setopt interactivecomments
{ date; launchctl list | grep gg.lem; } 2>&1 | tee ~/lem-check/report/10-before.txt
```

Log `lemcheck` out (Apple menu > Log Out lemcheck…); your own session stays. On the other device,
the Mac goes offline in the dashboard within a minute or so. Log in as `lemcheck` again (the
release server of tab A, if still running, ended with the logout; no later step needs it). Open
Terminal.app:

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
L=~/.local/bin/lem
{ date; launchctl list | grep gg.lem; $L status; tail -n 20 ~/.local/state/lem/engine.log; } 2>&1 | tee ~/lem-check/report/10-after.txt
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
export PATH=/opt/homebrew/bin:$PATH
L=~/.local/bin/lem
{
  date; sysctl -n kern.bootsessionuuid; ls -l ~/.local/lib/lem/run/
  launchctl list | grep gg.lem; $L status
  tail -n 30 ~/.local/state/lem/engine.log
} 2>&1 | tee ~/lem-check/report/11-after.txt
```

**Expect:** a different `kern.bootsessionuuid`; `run/tmux.sock` is a socket again (the one left
by the old boot was replaced); both jobs running; the engine connected; its log shows a clean
start, no error about the socket. In the browser, **Create terminal** works.

## 12. [lemcheck] A revoked engine under launchd

On the other device, open this Mac, **New terminal**, **Create terminal**, and keep it open and attached (a revoked
engine with an attached terminal is the case that hung on 2026-12-01, F8). Then, in the dashboard,
**Remove machine** (this revokes it). The terminal on the other device ends at once. Then on the
Mac, for about two minutes:

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
L=~/.local/bin/lem
{
  for i in 1 2 3 4; do date; launchctl list | grep gg.lem; sleep 30; done
  $L status
  tail -n 20 ~/.local/state/lem/engine.log
  ls -l ~/.local/state/lem/
} 2>&1 | tee ~/lem-check/report/12-revoked.txt
```

**Expect:** within seconds of the removal the engine exits with status 3 and boots its own job out
(ADR-0008 §12 Q4, F9): from the first `launchctl list` on, **no** `gg.lem.engine` row (no respawn
every 30 s), while `gg.lem.tmux` keeps running; the log ends with `this machine was removed by its
owner` and `gg.lem.engine booted out`, with nothing after; `lem status` shows `gg.lem.engine: not
loaded`, `engine: not running (pid N was the last run's)` and `REMOVED by its owner`; the state
directory holds a `revoked` file. Note anything macOS showed (a notification, a crash report
dialog).

If `launchctl list` still shows `gg.lem.engine` **with a PID** a minute after the removal, the engine
is hung in its shutdown (F8 again). Take its goroutine stacks before anything else, then let
launchd go on:

```zsh
setopt interactivecomments
pid=$(launchctl list | awk '$3 == "gg.lem.engine" { print $1 }'); echo "pid $pid"
ps -ax -o pid,ppid,stat,command | awk -v p="$pid" '$1 == p || $2 == p'
kill -QUIT "$pid"; sleep 2
tail -n 600 ~/.local/state/lem/engine.log > ~/lem-check/report/12-sigquit-stacks.txt
```

Then enrol the Mac again, as the re-enrol instruction says (the removed machine's engine stopped
itself; `lem enroll` must start it again, while a job turned off in Login Items would stay off).
Approve the code on the other device as in step 3:

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
L=~/.local/bin/lem
{
  ls -l ~/.local/lib/lem/engine-stopped-itself
  mv ~/.local/state/lem ~/.local/state/lem.removed
  $L enroll; echo "enroll: exit $?"
  sleep 15; launchctl list | grep gg.lem; $L status
  ls -l ~/.local/lib/lem/engine-stopped-itself
} 2>&1 | tee ~/lem-check/report/12-reenrol.txt
```

**Expect:** the marker is listed before the enrolment and gone after it; `lem enroll` ends with
`Started Lem Engine (gg.lem.engine): it had stopped itself when this machine was removed.`; the job
runs with a PID, `lem status` shows the engine connected, and the Mac shows online in the
dashboard (a new machine), with nothing else typed.

## 13. [lemcheck] Uninstall typed in a Lem terminal

The engine runs again, enrolled anew in step 12, and Lem's terminal server still runs. Open a pane of it from Terminal.app, and type the uninstall there yourself, as a user
would in a browser terminal. The pane's output also goes to a file: the pane and the whole server
are gone before anything could read them afterwards (on 2026-12-01 the pane was driven with
`tmux send-keys` and its text was lost, D10).

```zsh
export PATH=/opt/homebrew/bin:$PATH
tmux -S ~/.local/lib/lem/run/tmux.sock new-session -s check \; pipe-pane -o 'cat >> ~/lem-check/report/13-pane.txt'
```

In that pane:

```zsh
~/.local/bin/lem uninstall --yes
```

**Expect:** it says the uninstall continues outside this terminal, detached, and prints a
`tail -f ~/Library/Logs/lem-uninstall-….log` line; then the pane (and the tmux client) ends. The
same text is in `~/lem-check/report/13-pane.txt`.
Back in Terminal.app:

```zsh
setopt interactivecomments
{
  sleep 5; for f in ~/Library/Logs/lem-uninstall-*.log(N); do echo "--- $f"; tail -n 15 "$f"; done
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

## 13a. [lemcheck] A Mac on v0.1.3, upgraded from a Lem terminal

Until v0.1.4 Lem Engine was called the agent, and a Mac installed by v0.1.3 runs it as the job
`gg.lem.agent` (ADR-0005 §6.9, `docs/operations/upgrade.md`, "Upgrading to v0.1.4"). The
`macos-installer.yml` job checks the move with a v0.1.3 built from source and test keys; this step
checks it with the **real, published v0.1.3** (the production key, the hosted control plane), from
a Lem terminal, as a Mac reachable only through Lem would be upgraded. Delete this step after v0.2.

Lem was uninstalled in step 13; the enrollment of step 12 is still in `~/.local/state/lem`, so
v0.1.3 uses it and asks nothing. Install the published v0.1.3, in tab B (`env -u CURL_CA_BUNDLE`:
this download comes from GitHub, not the test server):

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
cd ~/lem-check
curl -fsSL https://lem.gg/install.sh | env -u CURL_CA_BUNDLE sh -s -- --version v0.1.3 2>&1 | tee report/13a-install-v013.txt
{
  ~/.local/bin/lem version
  launchctl list | grep gg.lem
  ls ~/Library/LaunchAgents | grep gg.lem
  plutil -extract ProgramArguments json -o - ~/Library/LaunchAgents/gg.lem.agent.plist
  ~/.local/bin/lem status
} 2>&1 | tee report/13a-v013.txt
```

**Expect:** `verified release 0.1.3 …` and an install that ends without an error and without an
enrollment question; `lem 0.1.3`, not a test build; jobs `gg.lem.agent` and `gg.lem.tmux` with
PIDs; plists `gg.lem.agent.plist` and `gg.lem.tmux.plist`; the program
`[".../.local/lib/lem/0.1.3/lem","agent","run"]`. The "Background Items Added" (macOS 26: "App
Background Activity") notification may appear: screenshot it as `13a-notice-v013.png`. If the
hosted control plane is still on v0.1.3, `lem status` shows the control channel connected and the
Mac is online in the dashboard; if it is already on v0.1.4, the channel is disconnected (`bad
handshake`: the control plane answers the old endpoint 410 Gone) and the Mac stays offline: then
run the next block in tab B instead of a Lem terminal, and expect the upgrade to end "installed and
running" with exit 0.

On the **other device**, open a terminal on the Mac in the dashboard (a Lem terminal), and in it:

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH CURL_CA_BUNDLE=$HOME/lem-check/tls/ca.crt
cd ~/lem-check
curl -fsSL https://127.0.0.1:8443/v0.2.0/install.sh | LEM_DOWNLOAD_URL=https://127.0.0.1:8443/v0.2.0 sh 2>&1 | tee report/13a-upgrade.txt; echo "exit ${pipestatus[2]}" | tee -a report/13a-upgrade.txt
```

In tab B, follow it: `tail -f ~/lem-check/report/13a-upgrade.txt` (Control-C when it has printed
`exit`).

**Expect:**

- `verified release 0.2.0 …`, then "Lem Engine was called the agent before v0.1.4: booting out
  gg.lem.agent and removing its plist; gg.lem.engine replaces it.";
- the browser terminal's connection drops, and the Mac shows offline: the test build cannot connect
  to a control plane still on v0.1.3. The installer keeps running in the terminal server;
- a "Background Items Added" / "App Background Activity" notification for the new job: screenshot
  it as `13a-notice-engine.png`, with the name it gives;
- after about a minute: "update to 0.2.0: version 0.2.0 is not healthy after 1m0s: Lem Engine did
  not connect to the control plane, and the version before it was connected; there is no rollback
  across the rename to Lem Engine (v0.1.4). The likely cause: the control plane has not been
  upgraded to v0.1.4 yet; the engine is installed and will connect when it is …", then install.sh's
  "lem install failed (status 1)" and `exit 1`. This is the expected end before the control plane
  is upgraded. (Already on v0.1.4: "Lem 0.2.0 is installed and running" and `exit 0`; the test
  build is not a v0.1.4 release, so its connection is not what this step checks.)
- no "terminal server restart pending" line.

Then, in tab B:

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
{
  echo "--- jobs"; launchctl list | grep gg.lem
  echo "--- old job"; launchctl print "gui/$(id -u)/gg.lem.agent" >/dev/null 2>&1; echo "print gg.lem.agent: $?"
  echo "--- plists"; ls ~/Library/LaunchAgents | grep gg.lem
  echo "--- engine program"; plutil -extract ProgramArguments json -o - ~/Library/LaunchAgents/gg.lem.engine.plist
  echo "--- engine processes"; pgrep -fl 'lem (agent|engine) run'
  echo "--- terminal server sessions"; tmux -S ~/.local/lib/lem/run/tmux.sock ls
  echo "--- state"; ls ~/.local/state/lem; ls ~/.local/lib/lem
  echo "--- status"; ~/.local/bin/lem status
  echo "--- rollback"; ~/.local/bin/lem update --rollback; echo "exit $?"
} 2>&1 | tee ~/lem-check/report/13a-after.txt
```

**Expect:** jobs `gg.lem.engine` (a PID) and `gg.lem.tmux` (the same PID as before the upgrade, in
`13a-v013.txt`), no `gg.lem.agent`, and `print gg.lem.agent: 113`; plists `gg.lem.engine.plist` and
`gg.lem.tmux.plist` only; the program `[".../0.2.0/lem","engine","run"]`; **exactly one** engine
process; the browser terminal's session still listed; `engine.log` next to the old `agent.log`, and
no `agent-stopped-itself`; `lem status` shows `gg.lem.engine: running` and the control channel
disconnected (connected if the control plane is on v0.1.4); `--rollback` refuses, naming "before
v0.1.4", with a non-zero exit.

Open **System Settings > General > Login Items & Extensions** and screenshot it as
`13a-login-items.png`: how many "lem" entries, and is one of them the old job? In **your** account:
`sudo sfltool dumpbtm 2>&1 | grep -B4 -A14 'gg\.lem' > /Users/Shared/lem-check-kit/13a-btm.txt`
(back in `lemcheck`: `cp /Users/Shared/lem-check-kit/13a-btm.txt ~/lem-check/report/`). Note
whether BTM still lists `gg.lem.agent`.

Finally, uninstall, in tab B (not a Lem terminal):

```zsh
setopt interactivecomments
export PATH=/opt/homebrew/bin:$PATH
~/.local/bin/lem uninstall --yes 2>&1 | tee ~/lem-check/report/13a-uninstall.txt
launchctl list | grep gg.lem; ls ~/Library/LaunchAgents | grep gg.lem
```

**Expect:** `Lem is uninstalled`; nothing listed by the last two commands.

## 14. [lemcheck] Pack the report, then log out

```zsh
setopt interactivecomments
cd ~/lem-check && cp server.log report/ 2>/dev/null
for f in ~/Library/Logs/lem-*.log(N) ~/Desktop/*.png(N); do cp "$f" report/; done
tar -czf /Users/Shared/lem-check-report.tgz -C ~/lem-check report && ls -l /Users/Shared/lem-check-report.tgz
```

Log `lemcheck` out. Everything else of it goes with the account in step 15.

## 15. [you] Delete the account, revoke system-wide grants, check for residue

1. **Full Disk Access is system-wide.** Open **System Settings > Privacy & Security > Full Disk
   Access**. If `tmux` (or `lem`, `bash`, `zsh`) was added during these checks, select it and
   remove it with **−**. (Files and Folders and Local Network answers were `lemcheck`'s own.)
2. Delete the account and its home folder (deleting it also removes its Login Items, logs,
   LaunchAgents and privacy answers). Paste one line at a time: long blocks pasted into a narrow
   Terminal wrap and split commands.

   ```zsh
   setopt interactivecomments
   sudo sysadminctl -deleteUser lemcheck
   ls -d /Users/lemcheck
   ```

   On 2026-12-01 `sysadminctl` said it removed the home folder and left most of it (D12). If `ls`
   still lists `/Users/lemcheck`, root cannot enter its `Desktop`, `Documents` and `Library`
   without Full Disk Access: in **System Settings > Privacy & Security > Full Disk Access**, turn
   on **Terminal** (add it with **+** if it is not listed), quit and reopen Terminal, then:

   ```zsh
   sudo rm -rf /Users/lemcheck
   ls -d /Users/lemcheck
   ```

   `ls` must say "No such file or directory". Then turn Terminal's Full Disk Access **off** again
   (or remove it with **−**) if it was not on before.

3. Copy the report out (lemcheck owns it and /Users/Shared is sticky, so removing it needs sudo) and remove the kit:

   ```zsh
   setopt interactivecomments
   cp /Users/Shared/lem-check-report.tgz ~/lem-check-report.tgz && sudo rm /Users/Shared/lem-check-report.tgz
   rm -r /Users/Shared/lem-check-kit
   ```

4. Remove the test server's marker of step 0:

   ```zsh
   setopt interactivecomments
   sudo rm /etc/lem-installer-test
   ```

5. The residue check. **Every line must say "No such file or directory", "no such user" or `0`**:

   ```zsh
   setopt interactivecomments
   id lemcheck
   ls -d /Users/lemcheck
   ls -d /Users/Shared/lem-check-kit
   ls -d /Users/Shared/lem-check-report.tgz
   ls -d /etc/lem-installer-test
   ls -d ~/.local/lib/lem ~/.local/bin/lem
   ls -d ~/.local/state/lem ~/.config/lem
   ls ~/Library/LaunchAgents | grep -c '^gg\.lem\.'
   ls ~/Library/Logs | grep -c '^lem-'
   sudo sfltool dumpbtm | grep -c 'gg\.lem'
   ```

   The `~` lines check that nothing of Lem reached **your** account. If the BTM count is not 0,
   macOS kept the deleted user's background items: note the count and send the `grep -B4 -A14`
   lines; that is a finding for ADR-0008 §6.7, not something to fix by `sfltool resetbtm` (which
   resets every app's items, for every user).

6. In the dashboard, the removed machine stays listed as removed. **Remove machine** on the one
   enrolled again in step 12 too (uninstall does not revoke it).

## Bail-out

Run this whenever a step fails badly, you stop early, or anything looks wrong, before anything
else. Skip the parts that do not apply.

1. **Dashboard** (other device): open the Mac, **Remove machine**. The test build then cannot
   connect any more.
2. **[lemcheck]**, in Terminal.app (not a Lem terminal):

   ```zsh
   setopt interactivecomments
   export PATH=/opt/homebrew/bin:$PATH
   ~/.local/bin/lem uninstall --yes; launchctl list | grep gg.lem; ls ~/Library/LaunchAgents | grep gg.lem
   ```

   Nothing should be listed. Log `lemcheck` out.
3. **[you]**: step 15 (Full Disk Access, delete the account, remove the kit and
   `/etc/lem-installer-test`, the residue check).

## What to send back

`~/lem-check-report.tgz`, `~/lem-check-09-btm-off.txt` (step 9) and any screenshots, plus a few
lines on:

1. the commit and run of step 1 (`report/01-kit.txt`);
2. the text of each dialog and notification: App Background Activity (3, 8, 13a), Gatekeeper (5),
   Files and Folders (6), Local Network (3, 7, 8): which name each gave, and whether 8 asked again;
3. per step, "as expected" or what differed; and the residue check's output (15).

Then `rm ~/lem-check-report.tgz ~/lem-check-09-btm-off.txt`.

The findings go into `docs/adr/0008-implementation-notes.md` ("Owner's checks on a real Mac"), and
each [A] they settle in ADR-0008 becomes a verified mark. The gate opens only after that.
