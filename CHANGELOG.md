# Changelog

All notable changes to Lem are listed here, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Lem is in alpha: versions are 0.x, and
a minor or patch release may change behaviour.

Every release is signed with the release key (see the [README](./README.md#release-key)). Update a
machine with `lem update`, or by running the installer again. Self-hosters: read
[upgrading](./docs/operations/upgrade.md) before moving the control plane.

## [0.3.0] - Unreleased

### Added

- **Lock**: ask for your passkey before a browser may open your machines. Turn it on in Settings. Each
  browser asks once every 30 days, and people you share with need no passkey. Off by default. Needs Lem
  Engine 0.3.0 on the machine. [How it works, its limits, and the way back if you lose your
  passkeys](./docs/lock.md).
- `lem lock status` shows whether Lock is on for a machine and which passkeys open it. `lem lock off`
  turns it off there.
- Self-hosters: `LEM_LOCK=on` offers Lock, and is off by default. Read
  [what it asks of the dashboard's host name](./docs/operations/self-host.md#lock) first.

## [0.2.3] - 2026-12-20

**Linux: needs kernel 4.13 or later.** Check `uname -r` before updating from 0.2.2, whose own updater
does not look: on an older kernel the update goes in and new terminals do not open. `lem update
--rollback` goes back.

### Added

- **Markdown files open as documents** in a terminal's file viewer, with the source one press away.
  JSON can be shown indented.
- **A workspace and its open pane have an address.** A reload or a link returns to them, and Back and
  Forward move between workspaces.
- `lem update`, `lem status` and the page say when the machine's terminal service is older than Lem
  Engine, and how to restart it.

### Changed

- Lem opens terminals with its own code instead of a library. The installer and `lem update` refuse
  a Linux kernel older than 4.13.
- A pane's movement commands are behind one Move row in its More menu.
- The Files panel takes the terminal's colours, font and size.

### Fixed

- A new terminal could fail to open on a busy machine, about once in several thousand.
- With one app open in two tabs, a request or a download could go over the other tab's connection.
- An app that takes the focus again by itself is no longer closed for it.
- What is typed right after an app opens goes to the app, without a click first.
- In Safari, an app opened for the first time could stay blocked after a reload.
- On a phone, the keyboard resizes a terminal once as it opens and once as it closes.
- In Chrome, a terminal could open deaf to a pinch or a drag until it was pressed.
- Enter held on Open no longer goes on into the app or terminal it opens.
- A link to another port starts the wait of the Add button again, so a press meant for the first
  port does not add the second.
- A machine removed in the dashboard can be connected again: run the install line in a terminal and
  answer yes. It becomes a new machine on the same control plane; the old state is kept aside.
- macOS: `lem uninstall` and `lem update` ask their questions instead of taking them as a no.

## [0.2.2] - 2026-12-19

### Added

- **Update a machine from the dashboard.** A machine with a newer release offered shows an Update
  button; the dialog names the versions, and the machine downloads the release, checks its
  signature and restarts Lem Engine. Open terminals keep running. Owner only; the machine installs
  only a signed release newer than its own. Needs Lem Engine 0.2.2 on the machine.
- **Paths in a terminal open the file.** Cmd- or Ctrl-click (or tap) a path such as
  `src/app.ts:42` and the file opens read-only at that line; other files can be downloaded. Owner
  only.

### Changed

- Connecting is faster: a relayed connection is taken after 3 s instead of 8, and a browser on a
  home network that hides its address is reached without a wait.
- Apps ask for compressed answers, and a request waiting its turn on a slow link no longer times
  out after 30 s.

### Fixed

- A dropped file can no longer land in a folder other than the one the pane showed.
- A closed terminal's emulator is freed with it, instead of staying in memory until Lem Engine
  restarts.
- An app shared while its program changed could cut off a guest who was given access again.

## [0.2.1] - 2026-12-18

### Added

- Paste a screenshot into a terminal: it is saved on the machine and its path is typed at the
  cursor, so a coding agent like Claude Code picks it up.
- Drop files on a terminal: the pane says where they will go, and their paths are typed. Never over
  an existing file, never through a link, never executable.
- Localhost links open as apps: click `localhost:5173` in a terminal and Lem offers to add that
  port as an app, or opens the one you have.

## [0.2.0] - 2026-12-17

### Added

- Lem's own terminal service, built on libghostty. Terminals keep their screen and history on the
  machine, and keep running while Lem Engine restarts or updates. A window that opens or comes back
  is sent the screen and its history at once.
- Terminal appearance: theme, colours, font, text size, spacing and cursor, in Settings or from a
  terminal's More menu. Ten known themes, one for light and one for dark, or a pasted Ghostty theme.
  Kept in the browser.
- Tabs show whether Claude Code or pi is working, waiting for you or done, on machines with Lem
  Engine 0.2.0.
- Terminal details show how fast keys reach the screen and how long each step of opening took.

### Changed

- **Lem no longer uses or needs tmux.** Terminals open in 0.1.11 are not carried over: the
  installer stops the old terminal server, which ends the shells in it. Finish your work in them
  first.
- **From 0.1.11, run the installer once** instead of `lem update`: that version cannot read this
  release's format. It says so and changes nothing. The machine stays enrolled.
- A job left running in the background of a terminal ends when that terminal is closed.
- A terminal under the pointer scrolls without a click on it first; typing stays where it was.
- A terminal open in windows of different sizes is drawn whole in each, at the size of the one in
  use.
- Home shows no sharing notices of its own: an acceptance or a join is a message when it happens,
  a dot on your avatar, and an entry in Activity.

### Fixed

- A window that falls behind heavy output is sent the current screen instead of every byte, so it
  catches up at once.
- A terminal that stops answering in the browser is loaded again by itself.
- Opening a terminal again asks the server for far fewer files.
- On iPhone and iPad, dialogs stay above the keyboard.

## [0.1.11] - 2026-12-13

### Added

- Workspaces with panes: split, resize, zoom one pane, and drag a pane to another place or onto
  another workspace.
- Reconnect on a network change: when Wi-Fi drops, a phone moves to the mobile network or a laptop
  wakes, the connection is restarted in place. Needs Lem Engine 0.1.11.
- Pane keyboard control: Ctrl+Shift+Space in a terminal hands the keys to the workspace.
- Terminal status: a terminal's title on its tab (your own machines), the bell, and browser
  notifications when a hidden terminal needs you.
- An Activity dialog for what needs you and what happened, with a notifications switch.
- An account menu in the sidebar; the sidebar collapses on every page.
- Phones: the key strip is always shown, the bars hide while you type, and fields no longer zoom
  on iOS.

### Changed

- Tiling is the only Workspace view. Self-hosters: `LEM_PANES` is retired; remove it from
  `lem.env`.
- The control plane's database moves forward and cannot be rolled back by swapping the image.
  Back up with `lem-backup` first; a rollback is a restore.
- The relay host's firewall rules and their check are now part of the deployment bundle.

### Fixed

- On iPhone and iPad, the first tap on a pane gives it the keyboard.
- The first click on a new terminal gives it the keys.
- A relay-only connection uses fewer relay allocations, so a relayed user can hold several panes.
- Control-plane races around connection leases, one of which could keep a connection's permit
  alive after its browser was gone.
- The phone More menu no longer closes under the finger.
- A machine with no network path, or a missing STUN server, is reported plainly.
- Relay over IPv4.

## [0.1.10] - 2026-12-10

### Added

- Open a terminal or app in its own browser tab, with a slim bar for its name, connection state
  and account. Self-hosters turn it on with `LEM_OWN_TABS=on`; it needs the resource frames on a
  domain of their own.
- Terminal: GPU rendering, find, plain URLs as links, correct widths for emoji, and the bell.
  Output from a flooding program no longer delays Ctrl+C.
- Program copy is a switch in a tab's menu and on the machine page. Selecting and copying text
  yourself is never blocked.
- Relay usage for what is shared with you is counted apart from your own machines'.

### Changed

- The control plane's database moves forward and cannot be rolled back by swapping the image.
  Back up with `lem-backup` first.
- The admin dashboard lists recent sign-ups and disabled users when sign-up is open.
- No engine change: upgrading machines is optional.

### Fixed

- An app or terminal can no longer take the keyboard by itself; an app that keeps grabbing it is
  closed.
- An app pane could stay blank after a slow first load. A pane with nothing to show now offers
  **Reload**.
- A connection that falls back to the relay replaces the direct attempt it gave up on.
- Sign-in and admin pages no longer speak of invitations when sign-up is open.

### Removed

- Publishing an app at a public address, which never shipped, is withdrawn. Sharing with a person
  is the way to give access.

## [0.1.9] - 2026-12-07

### Added

- Share an app with another person, by email or link, as **Can use**. The guest reaches that one
  app and nothing else on the machine; the engine enforces this. Needs Lem Engine 0.1.9 on the
  machine that runs the app.
- If a different program takes over a shared app's port, guests are paused until you confirm,
  after a fresh sign-in.
- Self-hosting: the resource frames can live on a domain of their own (`LEM_ORIGIN_SUFFIX`,
  `lem-renew --move`). Sharing apps is offered only when that domain is a different site from the
  dashboard's. See [the frames' domain](./docs/operations/frame-domain.md).
- The admin dashboard lists show emails and machine names.

### Changed

- The control plane's database moves forward and cannot be rolled back by swapping the image.
  Back up with `lem-backup` first.

### Fixed

- iPad and iPhone: the dashboard no longer moves in Safari, also after the keyboard was open.
- The key bar's Hide keyboard button keeps the keyboard down.
- A newly installed machine no longer reports lost state on its first run.
- A guest's header on a phone no longer cuts off its controls.
- macOS: uninstall no longer fails now and then while the engine is stopping.

## [0.1.8] - 2026-12-06

### Added

- "Connect an app" lists what is already listening on the machine, with the page title, port and
  program. Needs Lem Engine 0.1.8, and sharing enabled on a self-hosted control plane.
- On a phone, a terminal gets the whole screen while the on-screen keyboard is up.
- The admin dashboard's Users list shows emails and searches part of an address.

### Fixed

- The dashboard no longer drags up and down on iPad and iPhone, and the sidebar's last row is
  shown in full.
- Layout fixes in the "Give access?" dialog and on app cards.

## [0.1.7] - 2026-12-06

### Added

- Share a terminal with another person, by email or link, as **Can view** or **Can type**. You see
  who is connected and can stop sharing at any time. View-only is enforced by the engine. Needs
  Lem Engine 0.1.7 on the machine that owns the terminal.
- A key bar above the on-screen keyboard on phones and tablets: esc, tab, ctrl, alt, arrows and
  common symbols.
- Paste in one step on phones and tablets with a long press.

### Fixed

- Program copy no longer uses tmux control mode, which could end every terminal on a machine.
  After upgrading a machine that ran 0.1.5 with program copy on, see
  [upgrading](./docs/operations/upgrade.md) for the one-time check.
- tmux 3.2a: the first keys after a reconnect were lost, and history lines carried trailing
  spaces.
- tmux 3.7 and later: a view-only guest could scroll and enter copy mode in the owner's pane.
- Races when a share is confirmed twice at once, or stopped while being confirmed.

## [0.1.6] - 2026-12-05

### Fixed

- 0.1.5 could end every terminal on a machine when a terminal closed while a program printed
  heavily. Upgrade every 0.1.5 machine while its terminals are quiet; on 0.1.5, setting program
  copy to Off avoids the fault.
- Program copy no longer costs CPU while you only watch a terminal.
- A program that queries the terminal no longer counts as you typing.
- Paste on phones and tablets: long press, then Paste.

## [0.1.5] - 2026-12-05

### Added

- Programs can copy to your clipboard (OSC 52). Lem asks first; each machine has the setting Ask
  first, Allowed or Off, and every copy is shown. A program can never read your clipboard. Needs
  tmux 3.2 or later.
- Scrollback scrolls locally in the page at a shell prompt, with selection across screens.
- Copy from the terminal with Cmd+C or Ctrl+Shift+C, and with a long press on phones.
- Removed machines and stopped terminals fold away in the dashboard.

### Security

- The hosted service's TLS now negotiates post-quantum key exchange (X25519MLKEM768).

## [0.1.4] - 2026-12-04

### Added

- The Workspace: terminals and apps open as tabs, and the layout is kept.
- Rename terminals, apps and machines. Names are unique per machine.
- Mobile terminal: touch scrolling, pinch to resize text, full screen.
- Each machine shows its engine version, with a note when an update is available.

### Changed

- The software on a machine is now Lem Engine. Its command, services and wire names changed:
  `lem engine run`, `lem-engine.service`, and `gg.lem.engine` on macOS. Re-run the installer on
  each machine; `lem update` on 0.1.3 refuses. Enrollment, keys and running terminals are kept.
- Self-hosters: upgrade machines you reach only through Lem before the control plane, the rest
  after it. The database moves forward; back up first. API calls with a session cookie must send
  the `Lem-User` header.

### Fixed

- Terminal: Shift+Enter, right-click, fit and paste.
- Resources of an offline machine show as unavailable.
- Security notices can be dismissed.

### Security

- A page signed in as one user can no longer act as another after the browser's session changes.

## [0.1.3] - 2026-12-01

### Added

- Signed releases for Apple-silicon Macs (macOS 15 or later).
- A monthly relay allowance per user on the hosted service; each delivered byte is counted once.

### Fixed

- macOS: a machine turned off in Login Items stays off, and a removed machine stops instead of
  restarting.

## [0.1.2] - 2026-11-30

### Added

- The dashboard asks before stopping a terminal or deleting an app.
- macOS groundwork: update, rollback and status under launchd.

### Fixed

- Connection setup races in the dashboard and the control plane's signaling.
- The install command shown in the dashboard comes from the control plane.

## [0.1.1] - 2026-11-30

### Changed

- One-command install: run at a terminal, `install.sh` installs, enrols and starts the engine;
  without a terminal it prints the one command that finishes.

### Fixed

- An `auto` connection falls back to the relay only when the machine cannot be reached directly.

## [0.1.0] - 2026-11-30

### Added

- First public alpha: Lem Engine for Linux (amd64, arm64), the control plane and the dashboard.
- Persistent terminals and your own web apps from any browser, over WebRTC, direct or relayed.
- Signed, short-lived permits for every connection, checked by the engine.
- Releases and `install.sh` signed with minisign.

[0.1.11]: https://github.com/lem-app/lem/releases/tag/v0.1.11
[0.1.10]: https://github.com/lem-app/lem/releases/tag/v0.1.10
[0.1.9]: https://github.com/lem-app/lem/releases/tag/v0.1.9
[0.1.8]: https://github.com/lem-app/lem/releases/tag/v0.1.8
[0.1.7]: https://github.com/lem-app/lem/releases/tag/v0.1.7
[0.1.6]: https://github.com/lem-app/lem/releases/tag/v0.1.6
[0.1.5]: https://github.com/lem-app/lem/releases/tag/v0.1.5
[0.1.4]: https://github.com/lem-app/lem/releases/tag/v0.1.4
[0.1.3]: https://github.com/lem-app/lem/releases/tag/v0.1.3
[0.1.2]: https://github.com/lem-app/lem/releases/tag/v0.1.2
[0.1.1]: https://github.com/lem-app/lem/releases/tag/v0.1.1
[0.1.0]: https://github.com/lem-app/lem/releases/tag/v0.1.0
