# Changelog

All notable changes to Lem are listed here, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Lem is in alpha: versions are 0.x, and
a minor or patch release may change behaviour.

Every release is signed with the release key (see the [README](./README.md#release-key)). Update a
machine with `lem update`, or by running the installer again. Self-hosters: read
[upgrading](./docs/operations/upgrade.md) before moving the control plane.

## [Unreleased]

### Added

- Your machines can reach each other's services. On a machine's page, under **Services**, add what listens there,
  such as a database, and press **Access** to give it to one of your other machines or to **All machines**. A
  program on that machine then reaches it with `lem connect postgres devbox`, or at a **Local port** you turn on.
  With Lock on, your passkey says which machines are **In your network** (Settings, **Lock**). Both machines need
  this release (`lem update`), and a self-hosted control plane comes first.
  [What it opens, and to whom](./SECURITY.md#access-between-your-machines).
- The dashboard can encrypt the names of your machines and workspaces and the layout of your workspaces, so
  that the control plane stores them without being able to read them. Off by default: `sealed_names` in the
  control plane's configuration, or `LEM_SEALED_NAMES=true`. Names stored before stay stored readable.
- The Agent view sets OpenCode's mode, Build or Plan, beside the model. The machine needs
  this release; from an older one the mode is only shown, as before.
- After a refresh, an app in a pane is on the page it was last on, and not on its start page. That page is
  remembered in that browser tab alone and never told to Lem's servers, and is forgotten when you close the
  pane or sign out.
- With herdr in a terminal, Sessions has the agent session of every pane, and each opens as a conversation
  of its own. Settings, Appearance, **herdr sessions** has it follow the focused pane instead. Update the
  machine with `lem update`.
- A program in a terminal whose sign-in ends on `localhost`, as a coding agent's own login can, has you asked
  in your browser too. When the sign-in is done, your browser cannot open the page it is sent to: copy that
  page's address, paste it into the question in Lem and press Finish. The machine hands it to the program
  that asked, once, within 10 minutes. Nobody else is told it, Lem's servers included. The question names
  the site the sign-in is at.

### Changed

- A machine your browser cannot reach directly opens about 2.5 s sooner.
- A terminal opens and comes back after a refresh sooner: the browser reaches the control plane, and makes
  the connection's certificate, while the terminal's page loads.
- A machine that runs the line from **Add machine** is no longer added at once. The dialog shows its name,
  which you can change, and adds it when you press **Add**. The machine waits for as long as its line
  lasts, 10 minutes, and is not added if nobody presses.
- When you add a machine, its terminal and the page show the same short code, such as `K7QM-2FXP`. It comes
  from the machine's key: if the two differ, the page is about to add another machine.
- When Lem cannot tell whether Lock is on before it adds a machine, it now says which of your machines did not
  say, and when each was last seen. You can remove one you no longer have right there.
- On a Linux desktop too, a program in a terminal that opens a web page with `xdg-open` has you asked in your
  browser, and no longer opens it on that machine's screen. Lem puts its own `xdg-open` in `~/.local/bin`,
  unless you have one there. It hands everything else to the system's: files, and whatever is opened outside
  Lem's terminals or while no page of yours can ask. `lem uninstall` takes it out.
  Deleted, it is there again when the engine next starts. One of your own in its place keeps it away, such as
  a link to the system's: `ln -sf /usr/bin/xdg-open ~/.local/bin/xdg-open`.
- Where Lock is offered, adding a machine in a browser that does not know your lock now asks first while any of
  your machines is offline: **Check again** once it is on, or **Add without Lock**. A machine you added a moment
  ago is given time to connect before Lem asks.
- A terminal whose connection goes quiet comes back about 3 seconds sooner. Update the machine with
  `lem update`.

### Fixed

- When a machine's engine stops or restarts, as `lem update` has it do, every open page is told before it
  ends. One could be missed, and its terminal then stood still for up to 30 seconds.
- Where your browser and your machine are each behind a router of their own, a terminal that opened over
  the relay moves to the direct path once that works. It could stay on the relay for as long as it was open.
- A terminal on a direct path that stops carrying data goes back to the relay after a few seconds. It
  stood still for good where the path still let the connection's checks through.
- A page you come back to, after a locked phone or a tab in the background, no longer shows **Couldn't connect**
  for a moment before it connects again by itself. A terminal, an app and the Agent view stay as you left them,
  with the quiet **Connecting** until they are live, and the page reconnects sooner. If that takes 30 seconds, the
  message is there, with **Try again**, while the page goes on trying. What only you can mend, a machine the page
  finds offline and a device without a network are said at once.
- An app that is slow to load says so from the moment it is connected, on the page's own background. Its pane
  was white and empty for up to 8 seconds.
- A browser whose connection a machine refuses, or that ends while it opens, gives its place on the relay
  back. It could keep one of a person's 16 for up to 10 minutes.
- The Agent view's Changes list has the files that OpenCode changes with its patch tool, as GPT models do:
  each file that a patch adds, changes, moves or deletes. Update the machine with `lem update`, then
  restart OpenCode.
- A terminal or app opened in Chrome takes one place on the relay, not three. With six or more open, some
  did not come back when their direct path was lost.
- Removing a machine ends its sessions and its open connections at once, and "unless seen since" counts
  only a machine that is online.
- The relay could drop data that was under its rate limit, which could end a large transfer. Self-hosters:
  [the patched relay](./docs/operations/coturn.md#the-patched-relay) corrects it. The relay image in the
  bundle is unchanged.
- A machine an admin removes with `lem-admin revoke-machine` has its sessions ended too, within about 2
  minutes, and is no longer listed as online.
- The Agent view and the list of sessions keep an agent in a herdr pane when the pane is moved to another
  workspace, and find it again after herdr updated in place. Until now it went missing.
- A file dropped on a herdr session goes to the folder that session works in, and one dropped on a terminal
  with herdr in front to its focused pane's. Until now both went to the folder herdr was started in. The Files
  panel opens in the focused pane's folder too. Update the machine with `lem update`.
- A terminal or app opened in Chrome or Edge, from a session's row on Home or anywhere else, has the keyboard
  each time. Now and then it opened without it, and what you typed was lost until you clicked in the pane.

## [0.3.3] - 2026-12-30

### Added

- After a refresh, a terminal shows its last screen at once, until the live one is there. In a browser you
  trust, the last screens of your own terminals are kept for an hour, encrypted, and go when you sign out.
  You can turn this off under Settings, Security. Self-hosters: needs the control plane of this release.

### Changed

- A program that paints its own background reaches the edges of its terminal: no border in the theme's
  colour round it, on a phone or a computer, down to the end of a phone's screen. A shell looks as it did.
- A terminal that reconnects keeps its last screen up until the new one is there, and says that it is
  connecting for as long. What is typed meanwhile is not sent.
- Several terminals that lose their path at once come back over the relay more often in Chrome: where UDP
  works, each asks the relay for one address and not three.
- A terminal or app that opens over the relay moves to a direct path as soon as one works, without a
  break, and the machine then sends nothing through the relay. It used to stay relayed. One whose direct
  path dies comes back over whichever path works first. If that is the relay, it tries for a direct path
  again after 30 seconds, and after twice as long each time another is lost, up to 5 minutes. One that has
  held for 5 minutes starts this over. A machine that has moved to another network offers its new addresses
  when a connection is restored.

### Security

- When access to a shared terminal or app is removed, what it last showed is taken off the guest's screen.
- The control plane no longer stores the names a machine gives its terminals and apps unless they are
  encrypted. A machine on an engine older than 0.3.0 still sends them readable: they are dropped, and its
  terminals and apps show as "Terminal" and "App" until you update it. Those stored before are erased from
  the database when the control plane is upgraded; backups keep them until they expire. What you share has a
  name of its own, which stays readable, as the people you share it with see it. A share that is open now may
  have taken that name from the terminal or app itself, and keeps it until the share ends. Self-hosters: the
  database moves forward (migration 23) and is written anew once, which needs free disk
  ([upgrading](./docs/operations/upgrade.md)); the control plane cannot be rolled back by swapping the image.
  Back up with `lem-backup` first; a rollback is a restore.
- A machine that was off when a passkey was removed from your Lock now hears of it as it connects, with no
  browser open. For that the control plane keeps a copy of the lock's signed changes, once your machines run
  this engine. The machine checks each change as it does one from a browser, so the control plane can hold one
  back but cannot make one up. [SECURITY.md](./SECURITY.md#the-control-plane) says what the control plane can
  read in the copy. Self-hosters: the database moves forward again (migration 24).
- A security issue in sharing with Lock on is fixed: update Lem Engine on your machines. With Lock on, an
  invitation whose **Give access** is not finished within about two minutes is now refused for a day:
  invite the person again.

## [0.3.2] - 2026-12-28

### Added

- `lem uninstall` ends by saying that your account still lists the machine, and where to remove it.
- The Machines page lists offline machines apart, and each machine has a menu to open, rename or remove
  it. A machine you no longer have, or that Lem was uninstalled from, can be removed there.
- `lem uninstall` asks whether to remove the machine from your account too. In a script,
  `--remove-from-account` does it and `--yes` alone leaves it. A copy of the machine, such as a cloned
  disk image, shares its key and is removed with it. The dashboard says which machines removed
  themselves. Self-hosters: needs the control plane of this release.
- Machines not seen for 30 days can be reviewed together, and those you tick removed. None is ever
  removed by itself, and one that has been online since the list was read is kept.

### Changed

- The Agent view, and with it Sessions and New session, is on for every account. Whoever runs the
  control plane can turn it off for one with `lem-admin entitle USER agent_view=off --note WHY`, and
  undo that with `lem-admin entitle USER agent_view=default`.
- Adding a machine from its link takes one press, also where you have to sign in again first. You can
  name the machine before you add it, and the page says "Added" once the machine has confirmed.
- On the hosted service, the dashboard's **Update** offers a new stable release by itself, soon after
  it is published and checked, and nothing reconnects for it. Self-hosters: a control plane built from a signed release still offers
  the release it is, and asks GitHub nothing.
- With the Agent view on, Home and the sidebar list the agent sessions of a machine over a connection
  that can list them and do nothing else, and that takes nothing from what your terminals and apps may
  connect with. Needs Lem Engine 0.3.2; the sessions of an older one are listed while a terminal of that
  machine is open.

### Security

- With Lock on, **Stop trusting** now also ends what lets a browser read the names of your terminals
  and apps, and takes the names off the screen at once. Before, a browser that had just used a
  machine, or another open tab, could go on showing them after a reload. No terminal or app could be
  opened. A browser where you stopped trusting before this release drops what it kept the next time
  it opens Lem.
- With Lock on, **Stop trusting** takes the agent sessions of locked machines off the screen at once, in
  every tab of that browser. Before, their titles and folders stayed until each tab was loaded again.
- With Lock on, **Stop trusting** also closes the open terminals and apps of locked machines at once, in
  every tab of that browser with the dashboard in it, until you unlock again. Before, one that was open
  could go on being used. One in a browser tab of its own ends as soon as the press is confirmed; Settings
  says until when it can go on if that takes longer.
- **Stop trusting** holds from the press, also when the page is loaded again before it got through, and is
  sent again until it has.
- **Stop trusting** also ends an unlock made while the browser was not trusted, which could last up to 12
  hours more, and Settings no longer says that you trust a browser before the answer to your press is in.

## [0.3.1] - 2026-12-26

### Added

- A machine whose terminals still run an older version of Lem says so on its page, with what a
  restart brings, such as the Agent view. **Restart terminals** closes them and starts the new version.

## [0.3.0] - 2026-12-25

**Upgrade the control plane first, then the machines.** Until a machine runs Lem Engine 0.3.0, its
terminals and apps cannot be created, renamed or removed from the dashboard; the update itself still
can be started there. Self-hosters: the database moves forward (migrations 19 to 22), and the
control plane cannot be rolled back by swapping the image. Back up with `lem-backup` first; a
rollback is a restore.

### Added

- **Agent view.** A Claude Code or OpenCode session in a terminal, shown as a conversation: read it,
  write to the agent, attach files, answer its questions, allow or deny what it asks to run, change
  the model and run its slash commands. The terminal stays one press away. It is off until whoever
  runs the control plane turns it on for an account
  (`lem-admin entitle USER agent_view=on --note WHY`).
- In the Agent view, each message and each code block has Copy, and a panel beside the conversation
  shows what the agent changed and the files of the session's folder.
- **Sessions.** With the Agent view on, Home, the sidebar and search list the agent sessions of
  every machine, those that need you first. **New session** starts Claude Code or OpenCode on the
  machine and in the folder you pick, with your first message. Needs Lem Engine 0.3.0.
- Notifications when an agent needs you or has finished: in the browser while Lem is open and, in
  Safari, as push notifications the machine sends with Lem closed. On an iPhone or iPad, add Lem to
  the Home Screen for push.
- **Lem's plugin for OpenCode**, beside the one for Claude Code. The installer and `lem update` add
  it to each of the two they find on the machine; `--no-plugin` on the install line leaves them out,
  and `lem plugin remove` takes them out. Needs Claude Code 2.1.336 or OpenCode 2.6.7.
- **Lock**, opt-in, in Settings: with Lock on, a machine admits only browsers unlocked with one of
  your passkeys. A browser you trust asks for the passkey once every 30 days. Add, name, rename and
  remove passkeys there. Turning Lock on ends every share; share again afterwards. If you lose every
  passkey, `lem lock off` in a terminal on each machine is the way back. Needs Lem Engine 0.3.0.
  Self-hosters turn it on with `LEM_LOCK=on`; it is off by default and needs the resource frames
  outside the dashboard's host.
- **"Trust this browser?"** after a sign-in. A browser you do not trust is signed out when it
  closes, and after 12 hours at most. Settings, Security has it too, with Stop trusting.
- **Add a machine with a link or a line.** The installer shows a link and a QR code: open it in a
  signed-in browser and press Add. Or choose Add machine in the dashboard and run the line it shows.
  Each works once, for 10 minutes.
- **A program in a terminal can open a web page in your browser**, such as the sign-in page of
  `gh auth login`: the pane shows the address and asks first. Owner only; needs Lem Engine 0.3.0.
- A link to `localhost` in a terminal opens the app at that page, not only at its start.
- CSV and TSV files open as a table in a terminal's file viewer, and simple SVG files as a picture.
- Connect more than one sign-in provider to an account, in Settings.
- An invitation link pasted into a message shows who shares what.
- An empty pane also lists what is shared with you.
- Settings show a preview of a terminal as you change its appearance.
- `scripts/verify-served.sh` compares the browser code a control plane serves with a signed release.

### Changed

- **Workspaces.** A plus in a pane's bar adds a pane. A pane moved to another workspace is followed
  there. A terminal or app open in one workspace can be opened in another, and is live in one at a
  time. The last workspace can be closed. Double-click a workspace's name in the sidebar to rename
  it.
- Compact, in the account menu, separates panes by one line, edge to edge.
- A pane has one header row, with its name, machine and controls. On a phone it is the only bar.
- Settings are short pages: Account, Security, Lock, Sharing, Appearance and Notifications.
- The names of terminals and apps are stored encrypted on the control plane and not read, once their
  machine runs Lem Engine 0.3.0. What you share has a name of its own, which the control plane and
  the people you share with can read.
- Someone you share with reads whose machine it is, not the machine's name.
- Removing a machine needs a sign-in within the last 10 minutes, as adding one does.
- Every way a sign-in can end has a page that says what happened and what to do next.
- The control plane keeps less: a finished enrollment loses its hostname and address, and new audit
  entries hold the network instead of the full address.
- On a phone a pane's menu no longer offers Full screen: the pane has the screen already.

### Removed

- Updating straight from Lem 0.1.3 or older. The installer refuses such a machine and changes
  nothing: install v0.2.3 on it first (see [upgrading](./docs/operations/upgrade.md)).

### Fixed

- On Chromium, a press on a pane just as it began to take presses could leave every pane deaf to the
  mouse and its wheel, after the next change of size, until the next click.
- Signing in with GitHub could end on a "Bad request" error.
- A Cmd- or Ctrl-click on a link inside a program that reads the mouse opened it twice.
- A link printed under a resting mouse could fail to open, or open the address that was there
  before.
- Cmd- or Ctrl-click on text that only looks like a path no longer opens the viewer on "No such
  file".
- In Safari, a terminal just opened could lose what was typed until it was clicked.
- In Safari, a reload with many panes could leave some of them failed.
- On iPhone and iPad, dictated words are typed once, not once for each correction.
- On a phone or tablet, a terminal scrolls under the first finger, without a tap before it.
- A slow page on a terminal with a long history could freeze the screen for someone else typing
  there.
- A guest could use up a terminal's connections and keep its owner out.
- Many panes reconnecting at once could use up the relay limit and be refused for minutes.
- One app opened in two tabs at once no longer ends up in two workspaces.
- An app in a tab of its own reloads at the page it was on.
- After a sign-out, an app's worker could bring its old cookies back.
- A page whose sign-in was ended from another browser goes to the sign-in screen, instead of staying
  up with every request refused.
- A terminal's connection could read "relayed" after it had become direct.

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
