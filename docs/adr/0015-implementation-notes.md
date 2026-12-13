# ADR-0015 implementation notes

## 1. The focus guard (§6, first slice)

Branch `fix/workspace-focus-guard`. Today's Workspace (tabs, split, stack), before any of ADR-0015's
tiling: a frame cannot keep the keyboard the dashboard did not give it. Own and shared resources are
treated alike. Two messages were added: `D`→frame `focus` (§1.1, "The give"), the message ADR §6.6
names, with both its meanings (the frame takes the keys; a terminal is armed by it), and terminal→`D`
`keys` (§1.8). §6.6's terminal gate is §1.8.

| What | Code |
|---|---|
| The guard: reads, the rule, strikes, the swallow | `web/dashboard/src/runtime/focus-guard.ts` |
| The covers, the close, the notes, the ring | `web/dashboard/src/components/WorkspaceView.tsx`, `components/workspace/Panes.tsx` (`Cover`, `TypeIn`, `FrameSlot`), `components/workspace/keys.ts` (the notes' text), `lib/toasts.ts` (a note that stays; one that takes another's place) |
| `D`'s own focus calls; frames out of the Tab order | `web/dashboard/src/runtime/frame-host.ts` (`focus()` marks the give and sends `focus`; `tabIndex = -1`) |
| The frames' answer | `internal/control/web/lem-frame.js` (`focus` taken as every `D` message is: after init, from its origin), `term.js` and `app-frame.js` (`onFocus`); the messages in `internal/protocol/wire/schema.json` and its generated files |
| The terminal's gate (§1.8) | `internal/control/web/term.js` (`KeyGate`, `gridFocuser`); `D`'s side: `FrameHost.onKeys`, `rearm()`, `FocusGuard.keys()`; the own tab's: `web/dashboard/src/tab/shell.ts` |
| The tab the user shows gets the keys | `web/dashboard/src/runtime/workspace.ts` (`show`, `wantsKeys`) |
| Tests | `focus-guard.test.ts`, `frame-host.test.ts`, `workspace.test.tsx`, `keys.test.ts`, `tab/shell.test.ts` (vitest); `internal/control/web/test/term.test.mjs` (`KeyGate`, `gridFocuser`); `web/tests-runtime/tests/specs/focus-guard.spec.ts` (Chromium, Firefox, WebKit) |
| Mutations | `web/dashboard/mutations.json` `focus-*`, `frame-tabindex`; `web/tests-runtime/fakecp/mutations.json` `focus-*` |

### 1.1 The rule

**A frame has the keys only by `D`'s own focus call** (`FrameHost.focus()`, which marks the give for
1 s, `GIVE_MS`, used once; one give at a time, so one the frame never answered ends at the next).
**The late answer.** The give is two moves: the window `focus()` lands at once and uses the give;
the frame's own answer to `focus` (the grid, the app's content) comes after. If the user has moved
the keys on in between, that answer takes them back into the frame with no give left. On CI's
Chromium a click on an app's menu 13 ms after its tab was shown met it, and the strike's swallow
ate the Escape that was to close the next dialog (e2e SA-07, from its trace and screenshot). So within
`GIVE_MS` of a give,
once, the given frame taking the keys back is put back where the user had them, a button too, with
no strike, note or swallow. A second time is a strike, as is any other frame then. The residual: a
frame the user has just given the keys can take them once more within 1 s, unseen for one read
(at most the key typed before it).
**A frame `D` has just hidden.** On Chromium the keys land in a frame `D` has just hidden (its tab
switched away, the Workspace's page left), 23 to 55 ms after the hide, up to three times in a row,
also after `D` took them back. First seen on CI (the runtime tab-switch spec, every run: the note
named the hidden app), then in e2e SA-07 on CI (the strike's swallow ate the Escape that was to
close a dialog, so the next step timed out, 2 of 4 runs of this branch, never on `main`). With a log of the guard's
reads, it also happened in SA-07 runs that passed locally: twice a run, once the hidden app had not
had the keys for 8 s. Chromium refuses a hidden frame's own `focus()` (measured, table below), and
no give went to it, so this is Chromium's late landing, not the app's act. So on Chromium a frame
found with the keys while hidden, within 200 ms (`LAND_MS`) of `D` hiding it, is not struck, once
per hide (review of d8ed92b9, S3-1: a second landing within the 200 ms is struck; Firefox and WebKit
land nothing late, so there it is struck at once): the
keys go back to the frame given them by `D`'s own give again (`FrameHost.focus()`, the `focus`
message too: with the window's `focus()` alone, the terminal's grid did not get them back and the
typing that followed was lost, SA-07's retry on CI), else where the user had them. A shown frame, and a frame hidden all along, are struck as before. The residual:
on Chromium, once within 200 ms of its hide, a hidden frame found with the keys is put back with no
strike. Chromium refuses a hidden frame's own `focus()`, so only a sibling's push could use it, at
most the key typed before the read.

- a press on the pane's **cover** (below);
- the pane's **Type in** button (the way in from the keyboard);
- a tab the user picks, opens or opens again on this device (`Workspace.show`; the frame gets the
  keys once it is drawn, within 10 s, `KEYS_WAIT_MS`, unless the user gave a pane the keys
  meanwhile; never a tab adopted from another device's document);
- full screen, and the copy question's **Allow**.

The frame given the keys keeps them while `D`'s document names it, through its window's blur and
focus (the user in another window and back). Once they leave it (to `D`, or anywhere), the give is
over. **Any frame found with the keys any other way is a strike, wherever the pointer is**: a frame
focusing its own element, `parent.focus()`, one frame focusing another's window, a frame not shown,
and an iframe `D` does not hold at all.

**The covers.** Every frame that does not hold the keys by `D`'s call lies under a transparent
element of `D`'s, and its slot has `pointer-events: none` (ADR §5.2, M-5: a cover alone does not
stop the pointer reaching an out-of-process frame on Chromium). A press on a cover is `D`'s event:
`D` gives that frame the keys and does nothing else with it (the first press is not passed on). The
cover goes once the frame has the keys and the press has ended (it stays to the press's end: on
Chromium the press's `mousedown` otherwise landed on the Workspace behind it and took the keys back,
measured), and comes back as soon as the keys leave. A frame cannot tell a press from its own grab,
so the old pointer reading (crossings, "a touch: unknown, so allowed", "the keys are `D`'s, so the
next frame to take them is the one chosen") is gone, with what it let through (§1.6).

**The give.** `FrameHost.focus()` focuses the frame's window (`contentWindow.focus()`) and sends the
frame `focus` (`{"v":1,"t":"focus"}`); the frame takes it as it takes every message from `D` (after its
init, from that origin only) and focuses itself: a terminal its grid, an app its content frame (its
own window before the content frame exists). It never focuses the frame element. Measured in the
harness on all three engines, a press on a terminal's cover and then the app beside it focusing its
own field:

| `D`'s give | Chromium | Firefox | WebKit |
|---|---|---|---|
| `iframe.focus()` (with or without the window's `focus()` after) | the app's grab unseen: it keeps the keys at 60 and 360 ms | seen, struck | unseen, as Chromium |
| the window's `focus()` alone | seen | seen | the terminal gets no keys |
| `focus` alone | seen; but 6 s or more after the user's last press, the terminal gets no keys | seen | seen |
| the window's `focus()`, then `focus` | seen, also after 6 s | seen | seen |

For an app the same held one level down: the connection frame focusing its content frame, then a
terminal's grab, was seen on all three. The frame cannot use `focus` to take anything: the guard
accepts a move only into the frame `D` marked, within 1 s, once.

A frame drops every message before its init (`lem-frame.js`), so a give to a frame not yet up (a
tab just opened) focuses its window at once and sends `focus` right after the init, if that comes
within 10 s (`GIVE_WAIT_MS`) and no other give was asked for meanwhile. Measured, a tab opened from
its machine page: with `focus` sent too early, Chromium opened it without the keys; with both sent
only at the init (2.5 to 5 s after the click), WebKit opened it without them; as above, all three
gave it the keys.
A frame up more than 10 s after the give opens without the keys; a press gives them. Not measured: a
frame up 5 to 10 s after the click on Chromium (its own `focus()` needs a recent press, above).
A give still held, for the frame's init or for the tab's frame to be drawn, is dropped once the
user moves the keys into a field of `D`'s (an `input`, a `textarea`, an editable element) or types
a key in one (`FocusGuard`'s `userField`; review of f30f65a9, R3-S2-2). Otherwise a terminal up
seconds after its open took the keys out of search or a rename field, armed (§1.8), and the rest of
the line and its Enter ran in the new shell. A button is no field: a menu handing the keys back to
its trigger as the tab opens drops nothing, so the give the user asked for still lands.
A pane open in its own tab (ADR-0014 §13) holds no frame: nothing to give, strike or cover. Its
Use here frames the tab again and asks the keys for it once drawn, as a tab shown does, through the
same held give and the same field rule.

**A frame reloaded in a new element** (`FrameHost.reload`: the "Still loading" hint's Reload, a
build mismatch at the open). The guard knows frames by element, so it follows the swap
(`FrameHost.onElement`, `FocusGuard.swap`) the moment it happens, not at the next render: else a
press on the pane's cover gives the keys to an element the guard does not know, and it takes them
back. The old element's grant, a give to it, its late landing and its hide go (a new document is
given nothing); the tab's strikes stay. The hint's Reload is a dashboard button over the pane,
outside its cover and its covered slot: a press on it moves the keys to the button, and is
neither a give nor a strike.

**The Connection dialog** (the pane's status, the status bar, the own tab's bar). A modal dialog
holds the keys while open, so the frame's window blurs and a terminal's gate disarms: nothing typed
reaches it (OT-E14). If the frame had the keys at the press that opened the dialog, the dialog
gives them back by `D`'s own give once it has closed and handed the focus back to its opener
(`keysBack`), so typing goes on without a click. In the Workspace, "had the keys" means the guard's
grant read at `pointerdown`, before the press moves the keys, not merely holding them: a frame that
took them itself, unread yet, gets nothing. Nor does a frame struck while the dialog was open
(review of 48c7f94b, V5-S3-1). The own tab's single frame goes on the page's reading (R4-S3-3).
Never from the keyboard (the frame had none), if the user is in a field of `D`'s by then, or under
an own tab's restore cover.

**The press.** The cover cancels its `pointerdown`, which leaves the press no mouse events: a tap's
come after its `pointerup`, when the cover is gone, and its `mousedown` put the keys back on the
Workspace (every tap test on the emulated phone failed so).

Known costs: wheel scrolling and hover do not reach a pane until it has been pressed; the first press
on a pane only gives it the keys (a button in an app needs a second click); a tap on a phone does the
same (on a phone one pane is shown, so this is once per pane switch). An app that focuses its own
field later, by no act of the user's (a chat on a new message, a timer), is struck, and closed at its
third time in 10 minutes; focusing its field as it opens is fine (the user's press gave it the keys).
After a strike the keys are in the Workspace: typing reaches nothing until the user presses their
pane again (the note names it). Checked by the runtime suite: selection and copy in the pane given the
keys, touch (a tap on a cover gives the keys), the mobile key bar, IME
composition in a terminal (Chromium, through CDP), full screen, the copy question and its Allow. Today's split has no drag-resize handle (ADR §5's comes with the tiling), so there is none to
break.

The Workspace's section takes the keys when no frame is to have them (`tabIndex` -1), so a press on
anything in it that takes no focus itself (a button, on WebKit) now moves the keys there from the
terminal. On a phone with the chrome stepped aside for typing, the chrome came back at that press's
`pointerdown`, the pressed button moved, and its click was lost (`guest-phone.spec`, Full screen,
WebKit, every run once the spec waited for the layout to settle). The chrome now does not move
during a press in the dashboard: it changes from the task after the click its last pointer's release
makes (`useStillWhilePressed`, `lib/viewport.ts`; unit-tested). A touch's or a pen's tap sends that
click in a task of its own after the pointerup (#354: on Chromium a timer ran between, and a tap on a
pane's More while typing was lost). Once the release is seen, only its click, a `pointercancel`, the
page hidden or left, a new press, or `RELEASE_CLICK_MS` (500 ms) after the release end the press: a
pen's hover and the window's blur (a give at the lift puts the keys in a frame) do not. A press the
dashboard never sees released still ends: at a pointer capture lost before the release, a
`pointercancel`, the page hidden or left, the window's blur, a move with no button down, and in any
case `PRESS_MAX_MS` (3 s) after its pointerdown, which can cut the wait after a long press short
(review of 43d6a444, V7-S3-2). The same press, held through its click, holds another device's
document back (`watchPress`, §4.6, §5.2).

### 1.2 Reads

`D` reads `document.activeElement` every 20 ms (`POLL_MS`) while its window is focused and a frame
or the body has the keys: M-4 saw every move within one 20 ms read on every engine, and a move from
one frame to another fires nothing in `D`. It also reads at every `focusin`, at its window's `focus`
and `visibilitychange`, and right after its window's `blur` (in the next task: a `focus()` of `D`'s
made inside it is undone by the move still under way, on Chromium and WebKit). No reads while the
document is hidden, nor while one of `D`'s own elements has the keys in a focused window (a frame
taking them from there blurs `D`'s window). With the window unfocused there are no reads, except
every 100 ms (`AWAY_POLL_MS`) while a frame has the keys: `D` gets no event when the window is
focused again with a frame holding them, and a frame can move them meanwhile. A read is one property
read and a lookup in the open tabs (a dozen at most). The guard's timers end with it (`stop()`).

### 1.3 A strike

- `D` takes the keys into its own document, never into a frame (on Chromium and WebKit a frame's
  `focus()` can land after `D`'s own `focus()` of another frame; the keys are then in the thief
  while `D` names the other frame, a move no read can see: measured). They go to the field the user
  was typing in, if `D` had them in one still there and drawn (an `input` or `textarea`, never a
  button: the next Enter typed for a terminal would press it, ADR §6.3 rule 3), else to the
  Workspace region itself (`tabIndex=-1`, where a key does nothing; it stands in for §6.3's workspace
  strip entry), else, with no Workspace drawn (another page), to `D`'s `body` through an element of
  `D`'s own focused and removed (a frame element's `blur()` alone leaves them in the frame on WebKit:
  CI's WebKit lanes).
- **An app is hidden while the keys are taken back.** Its frame element gets `hidden` for 300 ms
  (`HIDE_MS`, past the last re-take), then is drawn again. On Chromium a frame that takes the keys
  again as `D` takes them (on its own `blur`) lands after `D`'s `focus()`, unseen, and holds them:
  measured, the app read 16 to 19 of 20 keys typed, whichever way `D` took them back (its own
  element's `focus()`; its window's `focus()` first; the frame element's `blur()` first; both). A
  hidden frame cannot focus itself on Chromium: hidden, it read none (0 of 20); hidden by
  `visibility: hidden`, 12. On Firefox the app read 0 of 20; WebKit allows the grab again and the
  guard sees each one (1 to 3 of 20). The app is hidden once the keys are back: hidden while it held
  them, on Firefox it was struck again at the next reads and closed at its first grab (measured). A
  terminal is never hidden. The pane is blank for those 300 ms. Those 16 to 19 keys were measured
  before the give became the window's `focus()` and `focus` (above). With the final code, 5 runs
  each, 20 keys: without the hide, Chromium read 0, 0, 0, 1, 2 and WebKit 0, 0, 0, 0, 1; with it,
  Chromium 0, 0, 0, 1, 1 and WebKit 0, 0, 0, 0, 1. Firefox read 0 every time, with or without it.
  The hide now saves at most the second key on Chromium. It is kept because the spec's bound of one
  key held only with it, but a runtime spec cannot reliably fail without it (§1.7).
- **The re-take.** On Chromium the same late landing hits a return into the Workspace: `D` names
  it, the keys are in the frame, no event comes (measured: about 7 ms after `D`'s `focus()`). So 20,
  60 and 160 ms after each return (`RETAKE_AT`), while `D` still names the Workspace, it takes the
  keys off it and on again (`blur()`, `focus()`), which moves them back (measured). Not on a field
  (it would cancel an input method's composition).
- **The swallow.** For 800 ms (`SWALLOW_MS`), and until every key held then is released (its
  repeats, a modifier held for it: Ctrl held, then K), key events in `D` are cancelled in the
  capture phase (`keydown`, `keypress`, `keyup`): the user's typing meant for the frame cannot press
  a button, move by Tab, or open the search with Ctrl+K. The first key pressed afresh after that is
  the user's. A key whose release `D` never sees ends it 5 s later (`SWALLOW_MAX_MS`). Nothing is
  swallowed when the keys go back to the field the user was typing in (review of d8ed92b9, S3-3):
  what they type next was meant for it.
- **The note** (a warning toast that stays until dismissed; one per pane while it is up):
  - an app: `The keyboard went to your app "app one" on "alpha" without a click from you. Lem took it back. Click "shell" to type there again.`, with **Close tab**;
  - a terminal: `The keyboard was moved to your terminal "shell" on "beta" without a click from you. Lem took it back.` Terminals run Lem's own code, so they are never blamed, counted, hidden or closed: what moves the keys into one is another frame. A terminal gives its grid the keys as a connection opens only if its frame already has them (`term.js`, `document.hasFocus()`; to find's field instead while find is open, `keysIn()`, as for `focus`): before, its reconnect took them from a dashboard button and the guard took them back with a note no one caused (the emulated phone's key bar test on WebKit, every run). One taking them from nowhere is named too (a push into it while the keys were on no element), except
within 1 s (`GIVE_MS`) of a give of `D`'s to it: its answer to that give, landing after the keys
moved on, is taken back with no note. And the grid asks for the keys again every 50 ms for up to 2 s while its frame has them and nothing in it took them (`focusGrid`): on WebKit the grid's `focus()` did nothing for up to about 600 ms after a tab opened, its window already focused, so typing went nowhere (measured, also with `textarea.focus()` called directly). A retry runs only while the frame still has the keys: one left running after they moved to a dashboard button took them back on WebKit, where an element's `focus()` takes its frame's window focus (CI's WebKit, the reconnect spec). Nor once anything in the frame has them or find is open (review of d8ed92b9, S3-4: a retry could take them from find's field, and find's typing then went to the shell). Both checks are unit-tested (`gridFocuser`, `term.test.mjs`). The note names where the keys went; `D` cannot tell which frame moved them.
  "Click X" names the pane that had the keys by `D`'s call, if any. Names go through `toastName`.
- **An app's third strike within 10 minutes** (`STRIKES`, `STRIKE_MS`; paced grabs add up) closes
  its tab, and the pane's note becomes `Lem closed your app "app one" on "alpha": it kept receiving the keyboard without a click from you.`
  It says the app received the keys, not that it took them: another frame can push them into it.
  The close is the Workspace's ordinary close, so it reaches the user's other devices as any close
  does.
- **Why close and not pause.** A pause would have made the frame element `inert`. Measured in the
  harness (an app focusing its own field; `parent.focus()` from its content; a sibling's
  `top.frames[i].focus()` into it), with `inert` set on the app's frame element:

  | Engine | own field | `parent.focus()` | a sibling's push |
  |---|---|---|---|
  | Chromium | takes the keys | takes them | takes them |
  | Firefox | takes the keys | refused | refused |
  | WebKit | takes the keys | takes them | takes them |

  `inert` stops a frame's own focus on no engine, so a paused app could still take the keys; the
  app's tab is closed instead.
- **The ring:** the pane head's and slot's border is the brand colour where the keys are (the last
  read), with "Has the keyboard." for screen readers.

### 1.4 The way in from the keyboard

Frames are out of the Tab order (§5.4), so each pane's slot starts with a **Type in *label*** button,
shown while it has the focus; it is `D`'s call (the frame takes the keys in a task of its own, so
Firefox's dropping a frame's `focus()` made inside the Enter that pressed a button no longer applies).
The button also sits between any two frames: on Chromium `tabindex="-1"` takes the
frame element out of the order but not its content, and Tab from one frame went straight into the
next's (measured, 6 of 6 presses on the base). With the button there, Tab out of a frame lands in
`D`, which ends the give and covers the frame again. With the final code the spec's Tab walk also
stayed out of the next frame without the button (Chromium; the runtime mutation survived), so it
is no longer the only thing that keeps Tab out. It stays as the keyboard way in.

**Screen readers** (review of d8ed92b9, S2). A covered frame's slot is `aria-hidden` until the frame
has the keys by `D`'s give: a screen reader's activation inside a covered frame would be the frame
taking the keys, a strike, and the third would close the app. Its Type in button stays in the tree
and is the way in; once given, the frame is in the tree again (`workspace.test.tsx`, mutation
`focus-cover-a11y`).

### 1.5 What it cannot prevent (limits)

- **Keys typed before the read.** A move is read within one `POLL_MS` plus `D`'s main-thread delay:
  measured from an app's `focus()` to its window's `blur` (the keys back in `D`), 5 to 17 ms on
  Chromium, 4 to 18 ms on Firefox, 2 to 26 ms on WebKit (two all-engine runs). At 40 ms a key, at most one key; the specs
  assert at most one. A burst faster than about 20 ms a key can lose two (review S2-3).
- **An app that takes the keys again on every loss** reads the same one key and no more: the first
  key typed after its first grab, before the first read. Its later grabs read none: hidden while
  the keys are taken back (`HIDE_MS`), it cannot take them on Chromium, and on WebKit each one is
  seen at the next read. Measured, 20 keys at 40 ms, 5 runs each: Chromium 0, 0, 0, 1, 1; WebKit 0,
  0, 0, 0, 1; Firefox 0 in all 5. The spec bounds Chromium and WebKit at 1 and Firefox at 0. No
  action on a strike can take back a key typed before the strike is seen; `inert` does not stop
  the grab (§1.3); only a frame that cannot take the keys at all would, which for terminals is
  §6.6's gate (§1.8) and for apps nothing the browser offers.
- **An app that takes the keys every 50 ms** reads up to one key per grab the guard strikes: shown
  again after a strike (`HIDE_MS` over), it grabs within 50 ms, and the key typed before the next
  read is its. Three strikes close it, so at most three. Measured, 20 keys at 40 ms, 8 runs each:
  Chromium 1, 1, 1, 2, 2, 2, 2, 2, and 3 once on CI; WebKit 0 six times and 1 twice; Firefox 0 in
  all 8 (1 in an earlier round). The spec bounds Chromium and WebKit at 3 and Firefox at 1. A
  lower `STRIKES` would close it sooner, and close a legitimate app on fewer false strikes too; it
  is kept at three.
- **A frame that grabs and then keeps the main thread busy** (review S2-3). Same-site frames can share
  `D`'s event loop (WebKit; Chromium without isolation between same-site origins, as production is
  today), and while the app's script runs, `D` cannot read. Measured (the spec "an app that takes
  the keys and then keeps its thread busy": the app grabs, then loops for 1 s while the user types 25
  keys at 40 ms): the app read 0 of 25 on Chromium, Firefox and WebKit, in the harness, where the
  frames run on other origins (Chromium: another site; WebKit: one process). The keys typed during
  the loop wait for the thread; by then the guard has already taken the keys back, as the grab
  blurred `D`'s window before the loop began. The grab is struck. A frame that loops first and
  grabs inside the loop was not measured.
- **The terminal's gate** (§1.8) keeps what is typed out of a terminal's shell; it cannot keep the
  keys there. A push into a terminal still takes them from where the user was typing (the guard
  takes them back, the note names the pane), and the keys typed in between go nowhere.
- **Focus reports.** A push moves xterm's own focus, so a program that turned on focus events
  (mode 1004: vim, tmux) gets xterm's fixed `ESC [ I` and `ESC [ O` from a push and its take-back.
  The bytes are always the same and carry nothing of the pusher's (review of f30f65a9, R3-S3-4).
- **A sibling's pushes can close another app.** A frame that pushes the keys into an app three times
  in 10 minutes gets that app closed; the note names the app, not the pusher, which `D` cannot see.
- **Paced grabs past the strike window are never closed.** An app that grabs once every 10 minutes
  or more reads about one key each time; each grab is struck and its note stays until dismissed.
- **Strike counts reset on reload** of the dashboard.
- **The iOS first-tap keyboard** (the system keyboard on a tap that gives a terminal the keys) needs
  a real device; not tested here.
- **`top.focus()`** moves the keys to `D`'s `body`: keys typed then reach no frame and are lost. The
  guard does not move them back.
- **What the browser refuses.** Chromium and Firefox do not let a hidden frame focus itself;
  Firefox and WebKit refuse `top.frames[i].focus()` into a hidden terminal. Where the browser allows
  it, the guard reads it.
- **Notes can push out other notes** (review S3-4). The corner holds four notes and the oldest goes.
  The guard's are one per pane while up, but frames pushing the keys into four panes in turn fill it,
  and a note such as a share ending can be pushed out before it is read. Not coalesced in this slice.
- **Popups and `alert()`** (review S3-6). The app sandbox allows popups and modals: right after a
  click in the app, `window.open` can take the system's keyboard focus, and `alert()` takes the keys
  until dismissed. `D`'s `activeElement` does not change, so the guard sees neither.
- **The re-take on a field** (review S3-7) is no longer done: after a strike from a field, the keys
  go back to it once, and the re-take runs only on the Workspace region (it would cancel a
  composition).
- **The harness's pointer** (review S3-8). The pointer is no longer read, so the old spec's synthetic
  Chromium crossings are gone. Not tested: real touch devices, iOS Safari, a hardware IME on Firefox or
  WebKit. The harness's emulated touch was (the mobile, key bar and touch paste specs).
- **Battery** (review S3-5, changed): with the window unfocused, no reads unless a frame holds the
  keys, and then every 100 ms rather than stopping (no event tells `D` the window is focused again
  while a frame holds the keys, and a frame can move them in the meantime).
- **One app in two tabs.** The app origin's worker (`label-sw.js`, from upstream) carries a request
  over a connected connection frame, the focused one first, and on a tie the one focused last; it
  cannot see which tab a request came from. The give focuses the frame's window, so a frame that
  holds the keys is a focused one. In a browser only the tab in front is focused, as before. Under
  Playwright every page is focused at once, so tab 2's frame, given the keys as it opened, carried
  tab 1's download and took it down as tab 2 closed (e2e O-19: 3 of 3 runs failed, `main` 3 of 3
  passed; the worker's clients showed both connection frames focused). O-19 now takes the focus out
  of tab 2's frame with a click on tab 2's dashboard before tab 1 downloads, as going to tab 1 does
  in a browser (3 of 3 passed). Routing by the tab a request came from would be a change to the
  imported worker, not made here.

### 1.6 Measured: the attacks before and after

Keys the hostile app read while the user types in a terminal: 8 keys at 40 ms (20 for the two
re-grab rows, 25 for the busy loop), `focus-guard.spec.ts`, all three engines in the harness.
"Base" is `main` with no guard (the first round's table, same attacks); for the rows added in this
round, base has no guard to fight, so the app gets every key typed after its grab, as in "a shown app
focuses itself". "Round 1" is this PR's first head: its table where measured, else as the review read the code. "Refused": the browser
did not let the app take the keys at all.

| The app's script | Base | Round 1 | Chromium | Firefox | WebKit |
|---|---|---|---|---|---|
| A hidden app focuses itself | WebKit 8; refused elsewhere | 0 | refused | refused | 0 |
| Pushes the keys into a hidden terminal | Chromium: 0, typing lost; refused elsewhere | 0 | 0, typing lost, a note | refused | refused |
| Pushes them into a terminal every 5 ms while the user types (20; into its shell) | this branch before §1.8, 3 runs: shown terminal 8 to 10 on Chromium, 0 elsewhere; hidden 0 | not measured | 0 | 0 | 0 |
| Pushes the keys into a hidden app | 8; Firefox refused | 0 | 0 | refused | 0 |
| The same, the keys on a dashboard button | 8; Firefox 0 | 0 | 0 | 0 | 0 |
| A shown app focuses itself | 8 | 0 | 0 | 0 | 0 |
| The same with the pointer resting over it (S1-1) | 8 | all after the grab: taken for a click | 0 | 0 | 0 |
| `parent.focus()`, pointer resting over it | 8 | all: taken for a click | 0 | 0 | 0 |
| After a strike the user Tabs, then the app grabs (S1-2) | 8 | all: taken for the user's | 0 | 0 | 0 |
| `top.focus()`, then focuses itself | 8 | 0 | 0 | 0 | 0 |
| Takes the keys again on every loss (20; 5 runs) | 20 | 0, tab closed | 0 to 1 | 0 | 0 to 1 |
| Takes them every 50 ms (20; 8 runs) | 20 | not measured | 1 to 2 (CI 3), tab closed | 0 (1 in an earlier round), tab closed | 0 to 1, tab closed |
| Three grabs 11 s apart | 8 each | 0, never closed (10 s window) | tab closed at the third | tab closed | tab closed |
| Grabs, then loops 1 s (25) | 25 | not measured | 0 | 0 | 0 |
| Tab, Shift+Tab out of the app (6) | 6 into the terminal | 0 | 0 | 0 | 0 |

Typing after a strike: Tab, Shift+Tab, Enter and Ctrl+K typed within 800 ms of it move nothing and
open nothing in `D` (spec "keys typed right after a strike"), all three engines.

### 1.7 Mutations

Every control has a test that fails without it.

**Dashboard (`web/dashboard/mutations.json`).** The `focus-*` entries and `frame-tabindex` (70 in all)
are all killed by vitest. Added in the third round: `focus-cover-a11y`, `focus-land-once`,
`focus-land-chromium`, `focus-keys-granted`, `focus-keys-read`, `focus-term-told`,
`focus-tab-rearm-named`, `focus-tab-rearm-cover`; in the fourth: `focus-give-supersedes`,
`focus-field-focusin`, `focus-field-key`, `focus-field-wait`, `focus-field-shown`; in the fifth:
`focus-leave-bound`, `focus-leave-reached`, `focus-leave-seen`, `focus-leave-give`; with the merge of
#272 and #273: `focus-reload-follow`, `focus-keys-back-field`; then `focus-leave-reclaim`,
`focus-leave-answered`, `focus-keys-back-grant`, `focus-keys-back-struck` (review of 48c7f94b). A reloaded frame's grant not carried over has no
entry of its own: the old element leaves the page with the keys, so the read that follows ends
the grant anyway. The gate itself (`KeyGate`, `gridFocuser`) is unit-tested in
`term.test.mjs` and guarded by the runtime entries below.

**Runtime (`web/tests-runtime/fakecp/mutations.json`).** An entry is kept only where a runtime spec
fails on a `[secure]` assertion without the control. These are kept and killed:

- `focus-grant`, `focus-give-message`;
- `focus-term-gate`, `focus-term-gate-blur`, `focus-term-session` (§1.8);
- `focus-term-connect` (WebKit);
- `focus-retake`, `focus-strikes`, `focus-strike-window`;
- `focus-terminal`, `focus-swallow`, `focus-type-in`, `focus-close`.

These were tried and dropped, each still covered by its vitest entry:

- **Every runtime spec fails, but before any `[secure]` assertion:**
  - `focus-poll`: without the read, no give is ever seen, so no cover goes;
  - `focus-give-window`: a press 6 s or more after the last one gives nothing on Chromium;
  - `focus-cover`, `focus-cover-press`: a press gives nothing;
  - `focus-to-body` (WebKit).
- **The spec passed with the control removed:**
  - `focus-frame-terminal`, `focus-frame-app`: on Chromium and Firefox the window's `focus()` and the terminal's own window `focus` listener give the keys without the message's answer;
  - `focus-cover-mousedown`, `focus-cover-pointer`, `focus-cover-held`;
  - `focus-type-in-sentinel` (above);
  - `focus-give-user` (Firefox);
  - `focus-into-d` (Chromium, and WebKit with the re-grab spec): the hide and the re-take now catch what it guarded in round 1;
  - `focus-hide`: killed in 1 of 5 runs only (§1.3).
- **S1-2 (Tab after a strike, then a grab) has no runtime entry of its own.** It is the same check
  as `focus-grant` (a frame holds the keys only within the give). Without that check the spec's
  first grab is not struck, so it fails at its setup, before its `[secure]` assertion. The
  dashboard's `focus-give-user` covers the user's Tab, and the spec runs on all three engines.

### 1.8 The terminal's gate (ADR §6.6)

The guard sees a push into a terminal only at its next read, and until then the terminal has the
keys. An app pushing them into a terminal every 5 ms (`top.frames[i].focus()`) while the user typed
20 keys in the app got 8 to 10 of them into the shown terminal's shell on Chromium (3 runs, spec "an
app that pushes the keys into a terminal again and again", this branch before the gate); Firefox
and WebKit moved no keys into the shown terminal, and no engine into the hidden one. The terminal
now refuses them itself (`term.js`, `KeyGate`):

- **Armed** by `D`'s `focus` (taken as before: after init, from that origin; the tab shell's too) or
  by a press in the frame (a trusted `pointerdown`, `mousedown` or `touchstart`: every frame without
  the keys is under `D`'s cover, so a press that reaches one is the user's choice of it). Made while
  the frame has the keys, either arms it; made before (the act that moves them), only if they arrive
  within 1 s (`ARM_MS`, the ADR's 1 s), and the act is live for that second itself (a key bar press).
  A give or press whose keys went elsewhere arms nothing later.
- **Disarmed** when its window loses the keys, and by a new connection while the frame has none: a
  reconnect keeps it armed only if the frame still has the keys.
- **Unarmed, nothing typed reaches the shell.** `keydown`, `keypress`, `beforeinput`, `input`,
  `paste`, `drop` and the composition events are cancelled and stopped in the window's capture
  phase, before xterm, the paste fields, find and its hand-back to the grid, the history view and
  the key bar; an input method's text left in a field is cleared. Key releases pass (they type
  nothing; the key bar and xterm keep their state by them). Everything else that sends to the shell
  (`term.input`) does so inside one of those events or a press, which arms. A dropped key shows
  "Click here to type" in the terminal (ADR §6.6). xterm's answers to a program's queries are not
  keys and still go: gating them would hang a program in a terminal not shown.
- **Back from another window.** The browser gives the keys back to the frame that had them, with no
  act of `D`'s, and the blur disarmed it. A terminal that takes the keys unarmed sends `keys`
  (`{"v":1,"t":"keys","has":true}`, terminal→`D`; schema and generated files). `D` reads at once
  and arms it again (`focus` alone, `FrameHost.rearm()`: no new give) only if it is the frame `D`
  gave the keys to (`FocusGuard.keys()`: granted after that read, so shown and named by `D`'s
  document). A push finds it not granted: it stays unarmed, and is struck. A give of `D`'s to another
  frame ends the grant at once, before the keys leave (review of f30f65a9, R3-S2-1): the user presses
  app H's cover while typing in terminal T, and H pushes the keys straight back into T before `D`'s
  first read. That read finds T no longer granted, so T is not armed again and the typing meant for
  H does not reach T's shell (for T left with the keys, see the next item). On a blur it sends
  `has: false`, and `D` reads at once rather than at its next poll. `keys` is not in ADR §6.7's
  table; it follows its rule (terminal frames only: `FrameHost` drops it from apps).
- **The frame a give leaves** (review of c7cac03d, R4-S2-1 to S3-2). Found with the keys while the
  give to H is under way, it is excused, as Chromium and WebKit land a give late (160 to 200 ms,
  measured; `LEAVE_MS`, 250 ms), and only while:
  - that give is the one that ended its grant (a later give to a third frame excuses nothing);
  - the keys have been seen nowhere else since: neither read elsewhere, `D`'s body included, nor
    moved to another element (a `focusin` in `D`'s document, which marks the keys reaching H even
    between two reads).

  Past that, the keys come back to `D` at once, with no strike or note, terminal or app (review of
  48c7f94b, V5-S3-2). As `D` sees it, the give did not land in time (a loaded phone, a busy main
  thread), and the frame did nothing `D` can tell from that, so an innocent app collects no strikes
  on a slow device. The frame now has no keys to hand on to H, and its own give's late answer no
  longer excuses it, so taking them again is struck. The give the user made is then made again to
  the pane they pressed, if it is still live (within `GIVE_MS`) and that pane shown, as for a late
  landing: the keys go where the user meant, not to the Workspace (review of 5164667a, V6-S3-1).
  That take-back then makes no re-takes of the Workspace (`RETAKE_AT`): on Chromium `D`'s document
  names the Workspace while the give lands, and a re-take would undo it (V7-S3-1).
  If the keys were seen elsewhere first, the frame found with them took them back: a push into a
  terminal, a grab by an app, struck as before.

  What this leaves an app: it reads what is typed for up to `LEAVE_MS` (250 ms) after each press of
  another pane's cover made while it holds the keys by the user's give, and nothing after it. The
  reclaim is uncounted, so repeating this never closes the app. But each time needs the user to
  give it the keys first (a press on its own cover) and then press another pane. Without strikes,
  the `LEAVE_MS` bound is what limits it (R4-S2-1).
- **Own tabs.** The tab shell holds no other frame that could push the keys, so it arms its terminal
  again whenever its page names the frame and no restore's cover is up (`tab/shell.ts`). A word
  refused under the cover of a back-forward cache restore is not sent again, so the shell arms the
  frame itself once the check is good, if the page names it (review of f30f65a9, R3-S3-1). That
  re-arm goes on `D`'s reading alone, not the frame's word, which holds only while the shell has one
  frame: a shell with more must arm as the Workspace does (R4-S3-3). A press
  arms it as in the Workspace. An own tab works as before: a click in the terminal; back from
  another window, the keys work again.
- **The note.** A push into a terminal is struck and named (`The keyboard was moved to your
  terminal ...`) wherever the keys were (§1.3), so a burst is named at least once (one note per
  pane while it is up). Terminals are still never blamed, counted, hidden or closed.

Measured after, the same spec: 0 of 20 reached the shell on every engine, hidden and shown terminal.
Its `[secure]` assertions fail with `focus-term-gate` (the gate off) and `focus-term-gate-blur` (no
disarm on a blur). The reconnect's disarm has a spec of its own ("armed no more": the frame's blur
suppressed, the keys on a dashboard button, a reconnect; a key event then shows "Click here to
type"), which `focus-term-session` (no disarm at the reconnect) fails, and a node test of
`KeyGate.session()`.

## 2. Wire and CP (§13 step 1)

Branch `feat/panes-step1-wire-cp`. `workspace_state` is one of version 1 (today's, unchanged) and
version 2 (§4.2's flat cells); the CP checks either, stores either, and answers what it stored. No
dashboard writes version 2 yet: step 2 does. The body cap is 32 KiB for both versions (M-10).

| What | Code |
|---|---|
| The schema: `workspace_state`'s two versions, `workspace_item`, `workspace_pane`, `workspace_cell`, `machine_id`; the 32 KiB cap | `internal/protocol/wire/schema.json`; `docs/protocol/messages.md` generated |
| The Go type: version 2 in `WorkspaceState.V2` | `internal/protocol/wire/messages.go` |
| §4.3's checks, rules 1-7, each refusal a `CheckError` naming its rule; `MaxBody` | `internal/cp/workspace/workspace.go` |
| Vectors: §4.3's cases, each accepted or breaking its rule alone (but `nine-children`), by number; a near-maximal document (about 23 KB, within 1 KB of the maximum); the schema's refusals | `internal/protocol/wire/gen/main.go` writes `protocol/vectors/wire/workspace-v2.json` and the `workspace*` cases of `http.json` |
| The dashboard: `WorkspaceState` is version 1 or 2; a stored version 2 is never adopted, merged into or written over (`later`), the page says "not saved" | `web/dashboard/src/api/types.ts`, `runtime/workspace-sync.ts` |
| Tests | `internal/cp/workspace/check_test.go` (every vector's rule, every rule covered); `internal/cp/server/workspace_test.go` (`TestWorkspaceVersion2*`: round trip, refusals store nothing, the cap at 32768 and 32769); `internal/cp/live/workspace_share_test.go` (another user's real share in a pane reaches nothing); `wire_test.go`; `workspace-sync.test.ts` (mutation `workspace-later-version`) |
| The fake CP: the same checks, checked against the vectors at start; machine IDs `m_01JDX5Q0Z8K3M4N5P6R7S8T9MA`, `…MB`, `…MG` | `web/tests-runtime/fakecp/workspace.mjs`, `server.mjs` |
| Rolling back past version 2 | `docs/operations/upgrade.md`, "Rolling back" |

Readings of §4.2-§4.3, none a choice: the empty pane counts as a leaf against 8 (§2, §4.8); a cell's
`parent` is an index into its own workspace's cells, so one in another workspace is out of range
(rule 3); `v` and the members must agree (Go's `V`, `V2`); 9 children are refused as rule 4,
checked before rule 5's 9 leaves (only the rule number differs).

Implementation decisions (the lead's, at review of #291; not the product owner's):

- **(a) A pane ID equal to a workspace ID is refused** (rule 1), stricter than §4.3: step 2 can
  then key a map, DOM id or drop target by either without confusing them.
- **(b) Version 1 written over a stored version 2 stays accepted by the CP** (§4.5 has the CP accept
  both versions on PUT). No legitimate client sends it: an older build never learns the version-2
  revision, and this build refuses to adopt or write over version 2 (the dashboard's `later`).
- **(c) Rule 7 keys a shared pane by `share_id`, not by resource.** A guest holding two active shares
  of one app could store two panes of it, which §3.3 forbids. A known gap: step 2's dashboard must
  key shared panes by resource (`machine_id`, `kind`, `ref`).
- **(d) A workspace's name is format `text`**, as every other user-typed name in the product:
  control, bidi and invisible characters refused, so emoji built with the zero-width joiner are
  refused too; `#` is allowed. Step 3's rename must say why a name is refused.
- **(e) No per-account switch gates version 2.** The CP stores version 2 for any account; only a
  hand-written client can write it before step 2, and it affects only its own account. Which
  dashboards write version 2 is a server-wide setting, `LEM_PANES` (§3, decision (f)).

## 3. Model, no new controls (§13 step 2)

Branch `feat/panes-step2-model`. With `LEM_PANES` on, the dashboard keeps the workspace as version
2: a tree of splits and leaves per workspace, panes as the leaves' content. A stored version 1 is
migrated and the migration written. Today's view (a tab strip, one pane or two) runs on that model
unchanged. With it off (the default), everything is as before: version 1, and `later()` refuses a
stored version 2.

| What | Code | Tests |
|---|---|---|
| The switch: `LEM_PANES` (`on`/`off`/boolean), `control.json` `panes.enabled`, me.response `panes`; the bundle, deploy docs, rollback | `internal/cp/config/config.go`, `internal/cp/server/auth.go`, `internal/protocol/wire/{schema.json,messages.go}`, `deploy/`, `docs/operations/{self-host,deploy,upgrade}.md` | `config_test.go` `TestPanesSwitch`; `site_test.go` `TestMePanesFollowsConfig`; `scripts/bundle-test.sh` |
| The model: tree, limits (8 leaves, 20 workspaces, 50 panes, 120 cells), encode and decode, the CP's check (rules 1-7) ported, rule 7 by resource, `w(x)` | `web/dashboard/src/runtime/layout/model.ts`, `sha256.ts` | `model.test.ts`: round trip over generated trees, decode total, `checkRule` equal to every vector's rule, SHA-256 against WebCrypto |
| `normalise` (§4.4) | `layout/normalise.ts` | `normalise.test.ts`: every vector, each step, a property over 1,500 generated states the schema takes |
| Migration (§4.5) | `layout/migrate.ts` | `migrate.test.ts`: empty, one tab, many, single/split/stack, 20 and 21 tabs, the largest version 1, dropped tabs, determinism |
| The edits step 3 needs: create, rename, close, reorder a workspace; open, duplicate, split, close, move, swap a pane; resize by weight; each refusal named | `layout/ops.ts` | `ops.test.ts`, with random edit sequences (`[secure]`: always a document the CP takes) |
| The per-workspace merge (§4.6) | `layout/merge.ts` | `merge.test.ts`: WB-09's named cases, two devices migrating, random edits on two sides |
| Today's view on the model: `project` (model to a version-1-shaped view), `fold` (a view change into the model) | `layout/today.ts`, `runtime/workspace.ts` | `today.test.ts`: a migrated version 1 shows as it did (400 generated documents) |
| Version-2 sync: the format (`V1`, `V2`), migration written over its revision, a stored version 2 normalised as untrusted input, the 409 merge, the deferred take (`hold`), the own check before any write, the refused-write banner | `runtime/workspace-format.ts`, `workspace-sync.ts`, `components/WorkspaceView.tsx` (`RefusedWrite`), `session/page.ts`, `App.tsx` | `workspace-sync-v2.test.ts`; `workspace.test.tsx` (the banner); mutations `workspace-v2-own-check`, `workspace-v2-normalise-read` |
| The current workspace per device | `runtime/persist.ts` (`lem.workspace.current.v1.<user>`) | through `workspace-sync-v2.test.ts` |
| A version-1 account migrates; a second browser sees the same layout; off again, "Not saved" | `web/tests-runtime/fakecp/server.mjs` (global hook `panes`) | `web/tests-runtime/tests/specs/workspace-panes.spec.ts` |

Implementation decisions (the lead's, not the product owner's):

- **(f) `LEM_PANES` replaces a per-account labs switch.** A server-wide setting, default off, wired
  like `LEM_OWN_TABS`. Turning it off after version 2 was written leaves the users whose documents
  moved "Not saved": the version-1 dashboard refuses to adopt or write over version 2 (`later()`),
  so nothing is lost, and turning it on again resumes. `docs/operations/upgrade.md`, "Rolling back".
- **(g) Step 2 is §13's model rows only, as the lead scoped it.** Left for step 3 or later: the
  `Workspace` class renamed `Workspaces`; slots placed from the tree; shared panes stored (they need
  the shares list in the runtime, and change what is visible); the keys ring and keys line; §6.3's
  rules with the 800 ms guard. The deferred take exists (`WorkspaceSync.hold`), with no caller until
  step 3's drags.

Readings of the ADR where another reading was possible:

1. **Rule 7 by resource is the dashboard's, stricter than the CP's** (decision (c)): a shared pane
   is keyed by its share and by `machine_id`, `kind`, `ref`; a terminal by `machine_id` and `ref`.
   "An accepted document comes back unchanged" therefore means one that passes the dashboard's check;
   every accepted vector does.
2. **`normalise` has a step 0 for IDs** (rule 1): a pane ID twice keeps the first entry; a workspace
   ID repeated or equal to a pane ID gets a fresh one. §4.4 lists no step for it; without it, a
   stored document breaking rule 1 could not be made writable.
3. **Overflow:** past 20 workspaces (only a merge makes that), the stored ones are kept first. A
   workspace past 8 leaves sends the rest in chunks of 8 to new workspaces after it; panes in no
   leaf go to new workspaces at the end, or past 20 workspaces into the last one with room, else are
   closed and counted. When every workspace is leafless, the first stays, holding the empty pane.
4. **A cell with both `split` and `pane`** is read as a split; its pane is then in no leaf and is
   placed as such.
5. **Migration's "the remainder to the last"** is the weight remainder (10000 split equally, the
   last child taking what does not divide); the last chunk of ⌈n/19⌉ tabs is naturally the smaller.
6. **A version 1 at revision 0 is not written back** (it is no stored document); at any later
   revision the migration is written at once, so every device then reads the same version 2.
7. **Focus is per device** in version 2 (the document has none); the migration's focused pane is
   selected on the device that migrates.
8. **Two empty panes in a split are one** in the model (§4.4 step 4), so another device, or a
   reload, shows one empty pane where this page still shows two. Accepted: an edge of today's view.
9. **Every write is checked first** (the CP's rules, rule 7 by resource, the schema with its 32 KiB
   cap). One that fails is a bug of this build: never sent, and the refused-write banner shows.
10. **Share panes found in a stored document are kept**, hidden, in the model: today's view never
    shows or closes them, and they are written back as they were. (Superseded in step 2b, §4: they
    are panes of the view.)
11. **A workspace closed here and changed on another device** is kept (the stored one), with the
    panes closed here as its empty pane (§4.6).

## 4. Step 2b: placed from the tree, shared panes, the keys (§13 row 2)

Branch `feat/panes-step2b`, on step 2. Still no new control: no workspace strip, no split button, no
dividers. With `LEM_PANES` off, and on with no new control, the screen is today's: one pane, side by
side, one above the other, full screen.

| What | Code | Tests |
|---|---|---|
| `Workspace` is `Workspaces` | `runtime/workspace.ts` and its users | the suites, renamed |
| Every frame slot a child of one flat grid, placed from the tree; never moved in the DOM | `runtime/layout/place.ts`; `Workspaces.shownTree`; `components/WorkspaceView.tsx`, `workspace/Panes.tsx` (`area`) | `place.test.ts` (today's three grids exactly; any tree tiles the grid); `workspace.test.tsx` (the layouts, a switch and another device's document: no frame leaves the DOM, every frame element the same) |
| Shared panes in the document: kept with their `share_id`, connected only through Shared with me | `Workspaces.reconcileShares`, `take`, `refold`; `layout/today.ts` (the view holds every pane); `Panes.tsx` ("Access ended") | `workspace-panes.test.ts`; mutations `share-pane-fits`, `share-pane-new-share`, `share-pane-one-terminal`, `share-pane-ended-replaced` |
| The keys line, the mark on the pane that tried, the take-back (the guard's, as it was) | `WorkspaceView.tsx` (`KeysLineView`), `workspace/keys.ts` | `workspace.test.tsx` |
| §6.3: the keys to the Workspace when their pane stops being shown; by no act of the user's (another device, an inventory read, a share's end, a pane taken to its own tab from another page) Enter and Space press nothing for 800 ms | `runtime/focus-guard.ts` (`HUSH_MS`, `setFrames(…, { auto })`, `moved`); `Workspaces.autoMark`; `accessEnded` | `focus-guard.test.ts`, `workspace.test.tsx`; mutations `keys-hush`, `keys-hush-hidden`, `keys-hush-gone`, `keys-share-end`, `keys-share-end-auto`, `keys-hush-held`, `keys-hush-release`; `web/tests-runtime/tests/specs/workspace-keys.spec.ts` (WB-19), runtime mutation `keys-hush` |
| Switching the current workspace; `hold` for presses and drags, wired to the deferred take | `Workspaces.switchTo`, `hold`, `setHold`; `lib/viewport.ts` (`watchPress`); `session/page.ts` | `workspace-panes.test.ts` |
| Review of #298: normalise's fall-through is loud (S3-1); share panes count against the tab cap (S3-3); a generator of deep and wide trees (S3-7); turning `LEM_PANES` on and machine IDs (S3-5) | `layout/normalise.ts` (`NotSettled`); `Workspaces.full`; `test-layout.ts` (`randomState(r, true)`); `docs/operations/upgrade.md` | `normalise-loud.test.ts`; `normalise.test.ts` (1,500 deep states: 1,303 four levels deep, 642 past 8 leaves) |

Readings of the ADR where another reading was possible (the implementer's, not the owner's):

12. **The file stays `runtime/workspace.ts`, and `useLem().workspace` keeps its name.** The class is
    `Workspaces`; the mutation lists and the specs name the file, and the view's own rename to
    "Workspaces" at `/workspaces` is step 3's.
13. **The tree drawn is today's view as a tree** (`shownTree`): one leaf, or a split of two in the
    layout's direction, its weights the current workspace's when its root is that same split. A tree
    of more than two leaves (only another build makes one) is still shown as today's view projects
    it (S3-4, step 3). Full screen draws the tab alone. A pane's head is drawn only for a placed
    leaf; before, the second head stayed mounted, hidden. Heads are not frames.
14. **The grid's tracks are `minmax(0, <weight>fr)`, the weights summing to 10000**, not fractions of
    one: fr values summing under 1 leave part of the grid empty.
15. **A share's pane is a pane of the view, as an own tab is** (§8: shared panes are synced). The
    view holding them fixes S3-2 (a reorder in the view no longer moves them) and S3-3 (they count
    against the tab cap) without a second count. Adopted from another device, it waits, unconnected,
    for Shared with me: the share by its ID, for the very machine, resource and kind; active, it
    connects as the guest; an active app share with no port is "offline"; listed but not active yet
    (invited, or waiting for the owner) it is "Waiting for access" (`pending`); listed but over, for
    another resource, or not listed, it is "Access ended" and does not connect, and only the user
    closes it (§8.2). Only that very share, listed active for that very resource, ever connects it
    again: a share ended stays ended (its states are final), so in practice that is a pane checked
    before the list had its share. (Corrected after review of #302, S3-4: this said "never
    connects".) Until the list is read, a terminal share's role is taken as `terminal.viewer`, the
    least. A document naming another share for the pane makes a new pane; the old connection ends.
    A share's pane in its own tab is skipped, and checked again at once on Use here (S3-5). Version
    1 still keeps a guest's tab this page's own.
    **One pane per shared resource, in version 2** (review of #302, S2-1, S2-2): Open on a share
    shows the pane of that machine and resource there is, terminal or app, whichever share it is
    through, as the document keeps one (rule 7 by resource); a pane whose access ended is never the
    answer: it is closed and the new share's opens in the focused pane. Version 1 is main's: by the
    share only.
16. **The keys' home is the Workspace region** (the focus guard's, as before), standing in for
    §6.3's "the strip's entry" until step 3 draws the strip. The reviewer's note (review of #302):
    from the region, the first Tab lands on the tab strip, and Enter on a tab shows it *and gives
    its frame the keys* (WB-19 relies on this). So past 800 ms, Tab, Enter hands the keys to a frame;
    from step 3's strip entry the same keys only switch workspaces, which gives none. Step 3 lands
    the strip entry as home, and amends §6.3 only if it keeps the region.
17. **The take-back puts the keys in the dashboard, not "back in the chosen pane"**: now ADR-0015
    §6.2 itself, amended (review of #302). The guard's rule (§1.3), measured: a give back into a
    frame right after a strike lands late on Chromium and undoes the take-back. The keys line says
    where they are.
18. **"No act of the user's" is a change made by another device's document (also the banner's "Use
    the saved layout", which adopts it whole), an inventory read that changes or closes tabs, Shared
    with me, a share's view ending, or a pane put in its own tab by another page.** Every update made
    inside such a change moves `autoMark`; the next render passes it to the guard. The user's own
    acts (a tab picked, a layout, a switch, another page) put the keys on the Workspace with no line
    and nothing held back: the user moved them.
19. **The 800 ms guard holds back Enter and Space only** (keydown, keypress, keyup, at the window, in
    capture), and not in a field; Tab still moves. It starts only when the frame with the keys by
    the dashboard's give stops being shown or leaves the page, in a layout effect, before the
    browser paints the change (review of #302, S3-2). A key held across the change (pressed for the
    frame, or in the 800 ms) stays held back past them, its repeats pressing nothing, until it is
    released, at most `SWALLOW_MAX_MS` more; a fresh press past the 800 ms is the user's (S3-3). A
    release in the 800 ms still reaches the strike's swallow's record of held keys, so a swallow
    ends with it (S3-1).
20. **The keys line** is one line over the top of the panes, under the tab strip, for 5 s, taking
    no pointer: in the flow it would resize every frame as it came and went, and a terminal's resize
    reaches its engine and every viewer. Its words: `Keys: Workspace. "shell" on "nas" is no longer
    shown.`, and for a strike `"app" on "nas" tried to take the keys. Keys: Workspace.` (a terminal:
    `The keys were moved to …`), beside the strike's note as before. The pane that tried is ringed
    while the line shows.
21. **`hold` is counted per holder** (`'press'`, step 3's `'drag'`): the document waits until the
    last lets go. A press is any pointer press in the dashboard, bounded as the press watch already
    is (3 s, its pointerup, cancel, blur, hidden). Version 1 ignores it.
22. **`switchTo` is the user's act and changes no document**: the current workspace is per device.
    No frame moves and none is given the keys.
23. **normalise's fall-through**: a second pass that changes the layout throws `NotSettled` in a
    development build and is logged in production (one line, `NotSettled: …`), which then runs up
    to four passes as before. The runtime harness serves the release build, so every runtime spec
    fails on that line (`web/tests-runtime/tests/lib/fixtures.ts`; its own test plants one: review
    of #302, S3-7).

Found while building, for the ADR's owner:

- §6.2 said a taken-back key goes "back to the chosen pane"; the guard cannot do that safely.
  §6.2 is amended (reading 17).
- §6.3 names "the strip's entry" as the keys' home; there is no strip before step 3 (reading 16).
- Version 2 keeps only panes on a machine ID of the minted form (step 2); a pane on any other ID is
  closed by the next document taken. The upgrade note's query lists such machines.

### 4.1 Changes with `LEM_PANES` off

Step 2b changes these with the switch off too (as the review of #302 listed them, S3-6). The first
two are security improvements; none changes what is saved.

| Change | Before (main) | Now | Where |
|---|---|---|---|
| The pane with the keys hidden by another device's version-1 document, an inventory read that closes or changes tabs, or another page putting the pane in its own tab | the keys taken back to the Workspace, silently | the same, and the keys line says so, and Enter and Space press nothing for 800 ms | `adopt`, `reconcile`, the `elsewhere` storage event count as automatic (`autoMark`); `focus-guard.ts` (`HUSH_MS`) |
| A guest's view ending (the share's end, a revoke) with the keys in its frame | the ended frame kept the keys | the guard takes them back to the Workspace, with the line and the 800 ms; the frame, losing them, posts `keys` `{has: false}` (below) | `watchEnds`; `accessEnded` in `WorkspaceView`'s guarded frames |
| A strike (a frame found with the keys) | the note that stays | the same note, and the keys line for 5 s with a ring on the pane that tried | `WorkspaceView.tsx` (`onStrike`) |
| Panes drawn | the `GRID` and `PLACE` class tables | `place()` from the tree, through `style`: the same tracks (`minmax(0, 10000fr)` for `1fr`); the unplaced second head no longer mounted hidden; the tab strip in a `relative` wrapper (the keys line's anchor) | `WorkspaceView.tsx`, `Panes.tsx`, `layout/place.ts` |
| `openShared` | by the share only | unchanged: the one-pane-per-resource rule (and replacing an ended pane) is version 2's only (review of #302, S2-2) | `runtime/workspace.ts` |

**A view frame's `keys` message** (found by `view.spec.ts` "view_size and stream_end carry numbers
and an enum only…", which lists what a view frame may post). The message is main's (the terminal's
KeyGate, §6.6), sent by every terminal frame, a view's included; a view's ended one now posts it
because the take-back above blurs it. Kept, and allowed in that list, for a reason of the design: a
view frame takes and holds the keys like any frame (its find field, its scroll keys; it sends no
input, but the keys are in it), and the guard needs its word both ways: `has: false` to read at once
where the keys went (the take-back, the ring, the line), `has: true` to give them back on a return to
the browser window only if it gave them. The spec now checks every `keys` message is exactly
`{v: 1, t: 'keys', has: <boolean>}`, nothing of the engine's, the pane's or the user's; runtime
mutation `term-keys-fields` (a title added) fails it.

## 5. Steps 3 and 4: the tiling, dividers and drag (§13 rows 3 and 4)

Branch `feat/panes-step3`, on step 2b. Everything behind `LEM_PANES`; with it off the screen is
step 2b's, and `/workspaces` redirects to `/workspace`.

| What | Code | Tests |
|---|---|---|
| The view is **Workspaces** at `/workspaces`; `/workspace` redirects in place (§3.5) | `lib/router.ts` (`canonicalWorkspace`), `shell/AppShell.tsx` | `router.test.ts`; `workspace-tiling.spec.ts` |
| One workspace list: create, rename, close, switch, drag to reorder, thumbnails; in the sidebar (default), as toolbar tabs, or as the numbered strip when the sidebar is hidden; every entry a drop target | `workspace/WorkspaceList.tsx`; the mount `workspace/workspace-list-mount.ts` | `workspace-panes.test.ts`; `workspace-panes.spec.ts` |
| The model first: every tiling action is an op on the tree; the old fields are projected from it | `runtime/workspace.ts` (`apply`, `splitPane`, `closeLeaf`, `zoom`, `resize`, `evenSizes`, `movePane`, `nudge`, `select`); `layout/ops.ts` (`moveToEdge`, `moveBeside`, `swapLeaves`, `evenSizes`, `fillEmpty`, `insertPane`, `replacePane`) | `ops.test.ts`; `test-layout.ts` (random edits include the new ops); `workspace-sync-v2.test.ts` |
| Geometry: rectangles, dividers with their hit area, zones, edges, the fit rule, neighbours | `layout/tile.ts` | `tile.test.ts` (`[secure]` the hit area never overlaps a frame; drag weights keep §4.3's rules) |
| Pane headers (name, machine, state; Split right, Split down, Zoom; Close, Even sizes, Move… in More), the empty pane's search and list, the three styles, the phone bar | `workspace/PaneHeader.tsx`, `workspace/Tiling.tsx`, `workspace/tiling/view-prefs.ts` | `workspace.test.tsx`; `workspace-tiling.spec.ts` |
| The cover: capture on the handle, the cover, every slot `pointer-events: none` from the press; the settle; `hold('drag')` | `workspace/tiling/drag.ts` (`capture`, `track`), `Tiling.tsx` (`coverUp`, `slotsOff`, the settle), `WorkspaceList.tsx` | `workspace-tiling.spec.ts`; runtime mutations below |
| Live dividers: terminals held at their size until a 250 ms rest; the tree written on release; keys per §5.4 | `Tiling.tsx` (`pressDivider`, `keyDivider`, `held`); `Panes.tsx` (`FrameSlot`'s `tiled`) | `workspace-tiling.spec.ts` (1 to 2 engine resizes for a 60-step drag) |
| Drag a pane by its header: five zones, the outer edges, a workspace entry; a resource from the empty pane's list onto a side or an edge | `Tiling.tsx` (`startGrab`, `targetAt`, `drop`) | `workspace-tiling.spec.ts` (each zone mid-drag, an edge drop, touch) |
| Review of #302, V-S3-1 to V-S3-3 | `Workspaces.openShared` (the share given replaces the pane, in its leaf), `reconcileShares` (version 2 only), `openNew` (`keysTo` cleared on replace) | `workspace-panes.test.ts` |

Runtime mutations, each run alone with `scripts/runtime-mutations.sh <name>` (all killed):

| Mutation | Removes | Killed by |
|---|---|---|
| `tiling-capture` | pointer capture on the handle | the three parts, mid-drag (the header holds the pointer) |
| `tiling-cover` | the cover | the three parts (the point over the app is the cover's) |
| `tiling-slots-drag` | the slots' `pointer-events: none` during a drag | the three parts; a press before it moves |
| `tiling-slots-press` | the same, at the press before the first move | a press before it moves |
| `tiling-settle` | the settle | both settle specs (after a drop; after a keyboard resize) |
| `tiling-hit-pad` | the padding that keeps the hit area off the frames | the hit-area spec |
| `tiling-held` (`[regression]`) | the terminals held during a divider drag | the resize count |

`keys-hush` still targets `this.now() < this.hushUntil || heldOver`, and is still killed by WB-19.

**Changed at the owner's request: live resizing (§5.2 amended).** §5.2 applied a divider's sizes
on release because resizing live sent the engine a resize at every step (M-6: 99 against 2). The
owner asked for live resizing. It is safe because the engine's resize is still bounded: the panes
follow the pointer, but each terminal's frame keeps its size until the pointer rests 250 ms, and
takes the final one on release, so a drag sends one resize per rest. The spec counts at most 2 for a
60-step drag; with the hold removed (`tiling-held`) every step sends one. The tree is written once,
on release. §15's "Live resize" row is removed.

Readings of the ADR where another reading was possible (the implementer's, not the owner's):

24. **The outer edges** (new, §5.2 amended): a 22 px band inside the panes' box; a drop there makes
    the pane span that edge at 30 % (`EDGE_WEIGHT`). A pane already spanning that edge gets the
    pane's own zones instead.
25. **Rename has no hint text**: a Name field and "At most 32 bytes." only when it is too long.
26. **The region keeps the accessible name "Workspace"**; the route, the nav item and the list say
    Workspaces. The keys line's "Keys: Workspace" and the specs read it.
27. **A resource is dragged in from the empty pane's list.** There is no rail of resources; the
    machine pages open as before (into the empty pane, else a new workspace, §4.4's rule kept).
28. **Move to workspace is flat in More**: one "Move to <name>" per other workspace, then "Move to
    new workspace", instead of a submenu.
29. **Full screen moved into More**, with the resource's own items; the three buttons are Split
    right, Split down, Zoom.
30. **Focus** hides the sidebar, the edge strip and the toolbar list; the headers stay (compact),
    and the top-right header holds an "Exit focus" button.
31. **The keys' home stays the Workspace region** (§6.3 amended; step 2b's reading 16). From it Tab
    reaches the first header's name, and Enter there gives that pane the keys; within the 800 ms
    after a change of no act of the user's Enter presses nothing (WB-19's runtime spec, green).
32. **The settle starts at the first change after the first draw**, not at the first draw: nothing
    has moved under a pointer yet.
33. **One pane per shared resource (V-S3-1):** a share whose role ranks higher (a terminal's typist
    or an app's user over a viewer), or any share given for a pane not connected, replaces the pane
    in the same leaf; a lower one shows the pane there is.
34. **The selected pane is drawn only as the phone's chip**; on a wide screen the keys ring marks
    where typing goes.
35. **For a drag the keys come to the dashboard** (so Escape ends it rather than reaching a frame)
    and go back to the frame that had them when the drag ends. A reorder in the list does not give
    them back.
36. **`/workspaces` with the switch off redirects to `/workspace`** instead of a not-found page.
37. **The fit rule counts the header**: 280 × 160 per pane, header included. A workspace that cannot
    fit shows one pane, with the chips to switch, its tree kept.
38. **Compact is the default on a fine pointer**, Comfortable otherwise; the style and the sidebar
    are per user and device (`lem.workspace.view.v1.<user>`), never synced, cleared at sign-out with
    the other workspace keys.
39. **Touch** uses the same pointer path: headers and dividers are `touch-action: none` and capture
    the touch's pointer. On Chromium a touch drag over a hostile app passes the same check as the
    mouse (DevTools touch input); WebKit and Firefox touch drags are not run (Playwright sends no
    touch moves there), so the Move items stay the checked touch path there.

Found while building, for the ADR's owner:

- WB-06 asks for a hostile counter that fails with any one part removed. On Chromium no single
  removal shows in the counter: the slots' `pointer-events: none` alone holds (M-5), and a header
  drag is not seen by the frame even with all three removed (Chromium sends a mouse press's moves to
  where it began). With all three removed the divider drag's counter fails. So each part is checked
  structurally mid-drag (the handle holds the capture, the point over the app is the cover's, every
  slot is `pointer-events: none`), and those checks kill each part's mutation.
- WB-06's remote-document case (a document adopted on focus moves the hostile pane under the
  pointer, then a click) is not planted on its own: the settle is one rule for every cause (it
  watches the shown slots' rectangles, whatever moved them), planted here through a drop and a
  keyboard resize.

### 5.1 Review of #305

| Note | Fix | Test; planted fault |
|---|---|---|
| S2-1: through the settle a header press gave its pane the keys, though a change had just moved it under the pointer | The headers take no pointer through the settle (`headOff`), as the slots: no keys, no drag, split, zoom or close | `workspace-tiling.spec.ts` (`[secure]` a header moved under the pointer by keyboard steps, clicked at once: no keys; after the settle, the keys); runtime mutation `tiling-head-settle`, killed |
| S3-1: the keys given back at a drag's end without checking the frame | `mayGiveBack`: only to a pane still shown, its access not ended, and no change of no act of the user's (`autoMark`) since the drag began; else they stay on the Workspace | `drag.test.ts`; dashboard mutation `drag-give-back-checks`, killed |
| S3-2: a gesture outlived its handle | `track` ends the gesture, applying nothing, when its pointer's capture is lost (the handle unmounted) and when the view or list unmounts | `drag.test.ts`; dashboard mutation `drag-lost-capture`, killed |
| S3-3: two touches shared one gesture | Only the primary pointer starts a gesture (`startsGesture`); a gesture follows its own pointer only; one gesture at a time | `drag.test.ts`; `workspace-tiling.spec.ts` (`[secure]` a second finger on the divider during a header press, Chromium); dashboard mutation `drag-own-pointer`, runtime `tiling-primary`, both killed |
| S3-4: a keyboard step resized the terminals at each press | The terminals are held at their size from the first step until the commit, as for the pointer | `workspace-tiling.spec.ts` (four steps: one or two engine resizes); runtime mutation `tiling-key-held` (`[regression]`), killed |
| S3-5: `aria-valuenow` behind the keyboard steps | Already live: the dividers are laid from the live weights. A test now reads it at each press, before the commit | `workspace.test.tsx` |
| S3-6: WB-07's reach; the coarse hit area | WB-07 records any node holding a frame removed or added (a `MutationObserver`), the frames' order, and a mark in every frame, through a swap, an edge drop, keyboard steps, a drop on another workspace's entry, a switch and a reorder. The coarse pointer's 24 px is checked | `workspace-tiling.spec.ts`; runtime mutation `tiling-hit-coarse`, killed |

Still Chromium-only: the runtime mutations (no entry names another project). The specs pass on
WebKit in `rt-box`; on Firefox (`runtime-e2e.sh`) they were run before these fixes.

Verification of 93adcf59 (review of #305):

- **V-S3-2, fixed:** a new gesture gave up the one under way only after it had set its own drag
  phase and hold, so the old one's end cleared them (two primary pointers at once: a mouse and a
  finger). `track` now gives up the live gesture first, then sets the phase and the hold itself,
  and clears both before the gesture's `end`; the handles no longer set them. `drag.test.ts`;
  dashboard mutation `drag-handoff`, killed.
- **V-S3-4, fixed:** WB-07 asserts that its swap and its edge drop happened before it checks the
  frames.
- **V-S3-1, a note:** the phone's pane chips give the keys (`show` sets `keysTo`) and are not under
  the settle: a chip row shifted by another device's new pane can take a tap meant for its
  neighbour, whose frame then gets the keys. The shown pane is the only one on a phone, so the
  user sees which took them before typing; the same class as step 2b's tab strip.
- **V-S3-3, a note:** stepping a second divider from the keyboard within 300 ms of the first drops
  the first's uncommitted steps (one timer, one slide). Not a security matter; it predates the review.

### 5.2 The menus could not be seen (field report)

Reported on staging (Brave, `LEM_PANES` on): a pane header's More menu opened out of sight. The
menu was drawn inside the header, which is `overflow: hidden` and a stacking context of its own
(`z-10`), so it was clipped to the header's height and the frame slots after it (also `z-10`)
painted over what was left; the first item's `focus()` also scrolled the clipped header, so its own
row slid out of view. The runtime spec still passed: Playwright scrolls an item into view before a
click, and scrolling the header brought "Move right" into the header's strip, where the click hit it.

| What | Code | Tests |
|---|---|---|
| Every menu (`MenuButton`) opens in the top layer (a manual popover), right after its button in the document, so no ancestor clips it, nothing paints over it, and the Tab order and ARIA are as before. Placed from the button's rectangle: below at its right edge, above when there is more room there, kept 8 px inside the window, its height capped to the room (it scrolls). The menu takes the pointer whatever its ancestors say (`pointer-events-auto`): a header takes none through the settle, and a menu opened from the keys then would let presses through | `ui/menu.tsx` (`placeMenu`, `raise`) | `menu.test.tsx`; `workspace-menus.spec.ts` (every item's centre and corners hit-test to the item, inside the window: each pane of a 2 × 2 grid in Comfortable and Compact, a short window, a narrow pane, the empty pane, a workspace entry, the View menus, the phone bar, the Share dialog's row, the full-screen pill; a menu opened from the keys during the settle) |
| Without the Popover API (Safari before 17, Chrome before 114, Firefox before 125) the menu is drawn in a portal: into the top layer its button is in (an open modal dialog, the fullscreen element), else the body; `fixed` at `z-40`, placed the same way. It carries `data-no-drag` as its button does, since its events still bubble through the button's React tree | `ui/menu.tsx` (`portalHost`) | `menu.test.tsx` (the portal path: placed, keyboard, closing, in a dialog, in the fullscreen element); `workspace-menus.spec.ts` (the grid's menus, the Share dialog's row and the full-screen pill, and the `[secure]` case, with the Popover API removed); runtime mutation `menu-portal-no-drag` (`[regression]`), killed |
| While any menu is open, and until no press is down and 300 ms have passed after the last closes (the settle), no frame slot takes the pointer, in either view | `ui/menu.tsx` (`useMenuShield`), `Panes.tsx` (`FrameSlot`) | `workspace-menus.spec.ts` (`[secure]` a menu over a hostile app, both paths: a click or a double click on an item, the outside press that closes it and a press right after reach no frame and give none the keys; the same with `LEM_PANES` off); runtime mutations `menu-slots` and `menu-settle`, killed |
| Through the same span a press on a pane header's handle does nothing (the headers' buttons work: one press on another More closes one menu and opens the other); a menu closes at a drag's press, the settle, a change of the shown slots and a workspace switch | `Tiling.tsx` (`menusSettled`, `closeMenus`) | `workspace-menus.spec.ts` (`[secure]` a press on a header's handle right after a menu closed gives its pane no keys); runtime mutation `menu-head-settle`, killed |

Found by the `[secure]` spec run with the popover removed: without `data-no-drag` on the portal, a
press on an item counted as a press on the pane header's handle and gave that pane's frame the keys
(the header's guard above now also stops that; the workspace entry's handle held the pointer, so
the item's click never came: `menu-portal-no-drag` is killed there).

Measured for `menu-slots`: without the control the outside press does not reach the app's document
itself (the focus guard's cover over the pane takes it), but the cover gives that pane's frame the
keys, so a press meant only to close a menu hands a hostile frame the keys. `menu-settle` is the
same for a double click's second press and for a press right after the one that closed the menu.

Verification of #312, follow-up: two dashboard controls that give a frame the keys lay where
menus open and took a double click's second press: the phone bar's pane chips (`workspace.show`),
under its menus, and the empty pane's list (it opens the resource), under the empty pane's More.
Both now take no press while a menu is open, through its settle, or through the layout's settle
(`chipLive`, `listLive`; `[secure]` cases in `workspace-menus.spec.ts`: the press that closes the
menu and one right after it show nothing, open nothing and give no frame the keys; runtime
mutations `menu-chips-settle` and `menu-list-settle`, killed). A header's Split and Zoom ignore a
press within the menus' settle too (no layout action is bound to a double click), and the portal's
host is taken once, at the open.

Notes, not changed: a press whose `pointerup` never comes (a right click's native context menu on
Linux or macOS) holds the menus' settle until the next press ends, as the layout's settle does; it
fails closed. The full-screen case of the dialog spec accepts no fullscreen element (a lane whose
browser grants none); the unit test covers the fullscreen host.

Not covered (a note, out of this change's scope): closing a modal dialog, or dismissing a toast,
that lies over a pane also uncovers a frame, and no settle follows; a second click on a centred
dialog's Cancel can land in a pane. The settle here is for menus only.

## 6. Step 5: the keyboard (§13 row 5)

Branch `feat/panes-step5-keyboard`. Behind `LEM_PANES`, in the tiling only. The focus gate
(§6.6) was built with the focus guard (§1.8) and is unchanged; so is the guard itself.

| What | Code | Tests |
|---|---|---|
| The chord: a trusted Ctrl+Shift+Space keydown, taken right after the gate's listeners (an unarmed frame's is dropped with every key) and before the view-mode branch, xterm, find, the history view and the key bar; cancelled; `focus_out` posted | `internal/control/web/term.js` (`paneChord`, the window `keydown` listener after `gated`) | `term.test.mjs` (`[secure]` untrusted events, Ctrl+Space, Shift+Space, IME, `keyBytes` nothing) |
| `focus_out`: frame→`D`, no fields; schema, Go type, vectors (8 refusals: a pane, a key, a command, text, `v` 2, a null member, the type's case, the 80 KiB cap) | `internal/protocol/wire/schema.json`, `messages.go`, `codec.go`, `gen/main.go`; `protocol/vectors/wire/frame.json`; `docs/protocol/messages.md`, `lem-wire-frame.js` (generated) | `go test ./internal/protocol/...`; `node --test` (the vectors) |
| The kind check: `FrameHost` hands `focus_out` on from terminal frames only; the tiling sets the handler on terminal panes only (two layers) | `runtime/frame-host.ts`, `components/workspace/tiling/pane-mode.ts` | `frame-host.test.ts` (`[secure]` an app's dropped; malformed, oversized, foreign window or origin dropped); runtime mutation `pane-focus-out-kind`, killed by `pane-mode.spec.ts` WB-02 |
| Taken only from the frame the focus guard holds as given the keys (`grantMark`), its iframe `D`'s `activeElement`, `document.hasFocus()`, shown, not full screen, not in pane mode; at most 4 a second per frame, every one received counted | `runtime/pane-mode.ts` (`focusOutTaken`, `FocusOutRate`) | `pane-mode.test.ts`; `pane-mode.spec.ts` (a terminal without the keys) |
| Pane mode: the keys to the Workspace region (a `D` element) on entry; every key cancelled at the window in the capture phase while it is on; the bindings; leaving by `D`'s own give | `runtime/pane-mode.ts` (`paneKey`, `isChord`), `components/workspace/tiling/pane-mode.ts` (`usePaneMode`), `Tiling.tsx`, `WorkspaceView.tsx`, `PaneHeader.tsx` (the status, the `selected` tone), `keys.ts` (`paneStatus`, `paneName`) | `pane-mode.test.ts`, `tiling/pane-mode.test.tsx` (each entry check alone: the grant, the tiling's kind check, the rate, the keys taken out of the frame); `pane-mode.spec.ts` (WB-04, WB-05, WB-11, limited pane mode, the full set) |

Bindings (§6.4 as amended 2026-12-12, review of #335, S2-1):

| Key | Limited (entered by a terminal's `focus_out`) | Full (the chord in `D`'s own document) |
|---|---|---|
| Arrows | select the neighbouring pane (`layout/tile.ts` `neighbour`) | the same |
| Enter | the keys to the origin pane, or to a pane selected 500 ms or more (`ENTER_DWELL_MS`); sooner: nothing, pane mode stays | the keys to the selected pane |
| Escape | the keys back to the origin | the same |
| The chord (trusted) | unlocks the full set | leaves |
| Shift+arrows | leave | move the selected pane (swap, or span the edge) |
| `z` | leave | zoom, unzoom |
| `%`, `"` | leave | split right, split down |
| `x` | leave | close the selected pane |
| `1`-`9` | leave | the workspace at that place (past the last: leave) |
| `h j k l` | leave | select left, down, up, right |
| Anything else, any key with Ctrl, Alt or Cmd | leave | leave |

"Leave" gives the keys back to where pane mode was entered from, the key dropped.

Readings of the ADR where another reading was possible (the implementer's, not the owner's):

40. **Split and close have keys of tmux's**, as §6.4 named none: `%` splits right, `"` splits
    down, `x` closes the selected pane (its connection ends; what runs in it goes on). In the full
    set only (§6.4 as amended).
41. **The keys go back at the release of the key that ended pane mode**, not at its press: until
    then that key, its repeats and any other key are `D`'s and dropped, so a held Enter or letter
    cannot type into the pane it hands the keys to. No release within 5 s (`SWALLOW_MAX_MS`), or a
    press or the window's blur meanwhile: the keys stay on the Workspace.
42. **The origin pane only if still shown** (§6.3 rule 5); else the keys stay on the Workspace
    region, the keys' home (step 3's reading 31), standing in for "the strip".
43. **`focus_out` needs the guard's grant**, stricter than §6.7's `activeElement` and
    `hasFocus()`: a terminal holding the keys by a push or its own `focus()` (struck, not granted)
    cannot enter pane mode. On entry the keys must be in the Workspace region with the window
    focused, checked at once and 200 ms later (past the guard's last re-take); else no pane mode,
    or it ends (review of #335, S3-4).
44. **Repeats and modifiers alone do nothing**; with Ctrl, Alt or Cmd any key (in the full set
    the chord again included) and Shift+Enter have no binding.
45. **A press anywhere, the window's blur, or the keys moving to any other element end pane mode**,
    the keys left where they are (a press gives keys only by its own rules).
46. **Selecting while zoomed moves the zoom** to the pane selected, so the selected pane is the
    one shown. Enter on the empty pane puts the keys in its list's search field.
47. **The chord in `D`** works anywhere on the Workspaces page with no modal dialog open; Escape
    returns the keys to the element that had them.
48. **Pane mode is the tiling's**: with `LEM_PANES` off, in an own tab and in full screen
    `focus_out` is taken by nothing; the terminal still keeps the chord from its program.
49. **The status** (review of #335, S2-2, S3-6, and the owner's screenshots) is one short line in
    the selected pane's own header, `role="status"`, in place of its buttons (they are the
    pointer's; a press ends pane mode): `Enter to type here` (the empty pane: `Enter to choose`),
    beside the header's own name, after the share's whose mark (`GuestMarker`, "Shared with you")
    for a shared pane, since a share's label and machine name are its owner's to choose (WB-11).
    It covers no header and no bar, on a phone too. The ring follows the keys' holder (§6.2): in
    pane mode `D`, so no pane has it; the selected pane's header has a quieter mark of its own, the
    surface tone and a dashed 1px outline in the muted ink. The Workspace region names the chord in
    `aria-keyshortcuts`.
50. **A view-only guest's terminal** enters pane mode as any terminal (WB-04: it gives away only its
    own keys); its chord is taken before the view-mode branch.

Open, for the ADR's owner:

- **Settings' short list and Off (§6.4) are not built.** A chord other than the default needs the
  terminal frame told which one, a `D`→frame message §6.7 does not have. Off alone would leave the
  terminal keeping the chord (it makes no key in xterm). Left for a decision.

Left as they are (review of #335, S3-5): keys typed between the chord and `D`'s take (one message's
time) still reach the shell; a second key pressed while the key that ended pane mode is held is
dropped, and if still held after the give its repeats type into that pane.

Not run here: Firefox (a box makes no WebRTC connection on Firefox; CI's full tier runs it);
real devices: an iPad with a keyboard and Safari on macOS (the chord's keydown reaching the frame,
iPadOS's own use of Ctrl+Shift+Space, the give at a key's release); the chord with an IME (M-7's
real-device check).
