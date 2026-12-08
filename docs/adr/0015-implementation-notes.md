# ADR-0015 implementation notes

## 1. The focus guard (§6, first slice)

Branch `fix/workspace-focus-guard`. Today's Workspace (tabs, split, stack), before any of ADR-0015's
tiling: a frame cannot keep the keyboard the user did not give it. No frame changed, no message was
added between `D` and a frame, and own and shared resources are treated alike.

| What | Code |
|---|---|
| The guard: reads, the rule, strikes | `web/dashboard/src/runtime/focus-guard.ts` |
| Wired to the Workspace, the notes, the ring | `web/dashboard/src/components/WorkspaceView.tsx`, `components/workspace/Panes.tsx` (`TypeIn`, `FrameSlot`'s `keys`), `components/workspace/keys.ts` (the notes' text) |
| `D`'s own focus calls count as the user's; frames out of the Tab order | `web/dashboard/src/runtime/frame-host.ts` (`focus()` marks the give; `tabIndex = -1`) |
| Tests | `focus-guard.test.ts`, `frame-host.test.ts`, `workspace.test.tsx`, `keys.test.ts` (vitest); `web/tests-runtime/tests/specs/focus-guard.spec.ts` (Chromium, Firefox, WebKit) |
| Mutations | `web/dashboard/mutations.json` `focus-*`, `frame-tabindex`; `web/tests-runtime/fakecp/mutations.json` `focus-*` |

### 1.1 Reads

`D` reads `document.activeElement` every 20 ms (`POLL_MS`): M-4 saw every move within one 20 ms
read on every engine, and a move from one frame to another fires nothing in `D`. It also reads at
every `focusin`, at its window's `focus` and `visibilitychange`, and right after its window's
`blur` (in the next task, not inside the event: a `focus()` of `D`'s made inside it is undone by the
move still under way, on Chromium and WebKit). The read stops while the document is hidden, and
while one of `D`'s own elements has the keys in a focused window (a frame taking them from there
blurs `D`'s window). A read is one property read and a
lookup in the open tabs (a dozen at most): 50 a second while a frame has the keys costs nothing
measurable next to a terminal's own rendering.

### 1.2 The user's act

The frame the user chose is set only by:

1. **A press in `D`'s own document** (`pointerdown`): the keys are `D`'s; a frame that then takes
   them is taken to be the one chosen (an app focusing its field as it loads; `D` holds nothing a
   frame could read through the keys).
2. **`D`'s own focus call on a frame** (`FrameHost.focus()`, which marks the give for 1 s,
   `GIVE_MS`): a pane's **Type in**, full screen, the copy question's Allow.
3. **A press in a frame**, as `D` sees it: the keys arrive in the frame the pointer is over. `D`
   sees the pointer cross into and out of each frame's element (`pointerover`, `pointerout`), not
   the press. Pointer knowledge counts only once a crossing came at least 300 ms (`SETTLE_MS`) after
   the frames last moved (a frame drawn under a still pointer fires crossings of its own). Where
   `D` has no such knowledge (no crossing seen yet, or the last press in `D` was a touch, which
   hovers nowhere), an arrival in a shown frame is taken to be the user's.
4. **A `D` element taking the keys** (`focusin` on anything but `body`) within 1 s of the user's
   press or key in `D` (a click, Tab, a dialog a click opened), unless it is the guard's own return.

Not the user's act:

- a key pressed in `D` by itself (a frame's `top.focus()` puts the keys on `D`'s `body`, and the
  next letter the user types lands there; it must not choose `D` and so let the frame take them
  next);
- the keys reaching `D`'s `body`;
- a `D` element taking the keys with no press or key in `D` just before. WebKit puts the keys on
  `D`'s last focused element on the way from one frame into another (a frame's `focus()` of a
  window, `parent.focus()`, a re-grab on blur): counted as `D`'s, it let the frame keep them
  (measured before this rule, while the guard still returned the keys into the frame the user
  chose: the app read 8 of 8 keys after `top.focus()`, and a re-grabbing app 20 of 20). With the
  keys now returned into `D` (§1.3) no runtime spec needs the rule any more; it stays, as the
  conservative reading, and its vitest fails without it.

### 1.3 The guard

- **The keys found in a frame that is not shown** are taken back at once, whatever the pointer:
  a strike. When that frame was the one the user chose (its pane was hidden by another device, say)
  the keys go to `D` and nothing is struck.
- **The keys found in a shown frame other than the one chosen,** without any of §1.2's acts: a
  strike.
- **A strike** takes the keys into `D`'s own document, never into a frame, not even the one the
  user chose: to the `D` element the user had them in if `D` was their choice, else to the
  Workspace region itself (`tabIndex=-1`, where a key does nothing; never a button, which the next
  Enter typed for a terminal would press: ADR §6.3 rule 3), else blurs the frame. ADR §6.3 names
  the workspace strip entry; today's Workspace has no workspace strip, and the region stands in for
  it. On another page the Workspace is not drawn, and the keys go to `D`'s `body`, through an
  element of `D`'s own focused and removed: a frame element's `blur()` alone leaves them in the
  frame on WebKit, which then read every key typed on that page, and the guard closed the tab
  that held them on its third read (CI's WebKit lanes; the spec "leaving the Workspace while
  typing in a terminal" fails without it). The user clicks back into their pane, as the note
  says. Returning the keys into the chosen
  frame was tried first and dropped: on Chromium and WebKit a frame's `focus()` is carried out in
  steps, and the last can land after `D`'s `focus()` of the other frame; the keys are then in the
  thief while `D`'s `activeElement` names the terminal, and no read can see it (measured:
  `parent.focus()` after a strike, a self-focus after `top.focus()` and a re-grab on blur read 8 of
  8, or 20 of 20, keys). From `D`'s own document every later move into a frame shows.
- **The re-take.** The same late landing hits a return into `D` on Chromium: `D`'s document names
  the Workspace, the keys are in the frame, and no event comes (measured: about 7 ms after `D`'s
  `focus()`). A `focus()` of the element `D` already names does nothing there; taking the keys off
  it and on again (`blur()`, `focus()`) moves them back (measured). So 20, 60 and 160 ms after
  each return (`RETAKE_AT`), while `D` still names that element, it does so. A user who clicks
  into a frame in between is not touched (`D` then names the frame).
- **The note,** once per pane while its strikes last (10 s, `STRIKE_MS`), a warning toast with
  **Close tab**:
  - `The keyboard went to "media", an app shared by "nas-owner", without a click from you. Lem took it back. Click "shell" to type there again.`
  - `The keyboard went to your app "app one" on "alpha" without a click from you. Lem took it back.`
    (no pane was chosen, or it was `D`)

  It says where the keys went, not who moved them: one frame can push them into another (M-4), and
  `D` cannot tell which did. Names go through `toastName` (cleaned, quoted, cut to 48).
- **The third strike within 10 s closes that pane's tab** and says so:
  `Lem closed "media", an app shared by "nas-owner": the keyboard kept going to it without a click from you.`
  This goes further than "offer to close": a frame that takes the keys again on its own `blur`
  holds them between any two reads, and in a fight `D` loses (measured: such a frame read 15 to 20
  of 20 keys while `D` returned the keys every 20 ms). Closing is the only end to it that does not
  leave the keys with the frame.
- **The ring:** the pane head's and slot's border is the brand colour where the keys are (the
  guard's last read), with "Has the keyboard." for screen readers. It used to mark the pane tabs
  open in; that pane keeps its dot (`PaneFocus`).
- **The way in from the keyboard:** frames are out of the Tab order (§5.4), so each pane's slot
  starts with a **Type in *label*** button, shown while it has the focus. Firefox drops a frame
  element's `focus()` made inside the Enter that pressed the button (measured), so it is made once
  more in the next task if the keys did not move. The button sits before the frame for a second
  reason: on Chromium `tabindex="-1"` takes the frame element out of the order but not the frame's
  own content, and Shift+Tab from an app went straight into the terminal's (measured: 6 of 6
  presses). With a `D` element between every two frames, Tab out of a frame lands in `D` first,
  which is the user's act in `D`, and the next Tab into a frame is then theirs.

### 1.4 What it cannot prevent

- **Keys typed before the read.** A move is read within one `POLL_MS` (20 ms) plus `D`'s main-thread
  delay. Measured from the app's own `focus()` to its window's `blur` (`timedGrab`): 9 to 21 ms on
  Chromium, 6 to 20 ms on Firefox, 2 to 22 ms on WebKit, over the runs of this branch. At 40 ms a
  key (a fast typist), at most one key; the specs assert at most one, and the final runs read none. On
  Chromium, a move that lands late (§1.3, the re-take) can hold keys until the first re-take, 20 ms
  later.
- **Chromium in the harness:** Playwright's injected mouse gives `D` no crossings into frames on
  Chromium (real input does, M-4). The spec dispatches the `pointerover` and `pointerout` Chromium
  fires itself, there only; Firefox and WebKit get real crossings from the harness's mouse. So on
  Chromium the shown-frame rule is tested against the crossings it expects, not ones the browser
  made.
- **Touch.** A tap gives `D` no crossing on Chromium and WebKit (Firefox reports `pointerType`
  `touch`), so after a touch the pointer is unknown and a shown frame's grab is taken to be a tap.
  A phone shows one pane, so the frames that matter there are the hidden ones, which are guarded
  whatever the pointer. A touch tablet in split view is not covered against a shown sibling. Real
  touch devices were not tested; the harness's emulated touch was (the mobile, key bar and touch
  paste specs pass).
- **The pointer resting over the thief.** A frame that takes the keys while the pointer rests over
  it looks like a click. The ring shows where the keys went.
- **A frame pushing the keys into another frame** strikes the frame that got them: its tab is the
  one closed on the third push. The keys never stay there; the cost is a closed tab, which the user
  can reopen.
- **`top.focus()`** moves the keys to `D`'s `body`: keys typed then reach no frame and are lost. The
  guard does not move them back (that would be a loop a frame could drive).
- **Tab from frame to frame:** on the base, Tab and Shift+Tab from the app went straight into the
  terminal's frame on all three engines (6 of 6 presses). `tabIndex=-1` alone did not stop it on
  Chromium, which keeps the frame's own content in the order (6 of 6). With a **Type in** button
  before each frame, every press out of a frame stops on a `D` button first, on all three engines
  (6 of 6).
- **What the browser refuses.** Chromium and Firefox do not let a hidden frame focus itself, and
  Firefox and WebKit refuse `top.frames[i].focus()` into a hidden terminal (the user's typing stays
  in the terminal shown: no strike, no note). Where the browser allows it, the guard reads it.

### 1.5 What it changes for the user

- After a strike the keys are in the Workspace: what the user types reaches nothing until they
  click back into their pane (the note says which). Returning them into the pane was dropped (§1.3).
- An app that focuses its own field later, by no act of the user's (a chat focusing its input on
  a new message, a timer), while the user types in another pane, is struck like a thief, and its
  third time in 10 s closes its tab. An app focusing its field as it opens is fine: the user's
  click that opened it chose `D`.
- Checked and unchanged (the runtime suite): clicks into terminals and apps, tab switches, split
  view, full screen, Tab out of an app, IME composition in a terminal (Chromium, through CDP),
  the program-copy question and its Allow, the pane menus and dialogs, the mobile key bar and the
  on-screen keyboard's viewport handling (emulated touch on Chromium and WebKit). Not checked: real
  touch devices, iOS Safari, a hardware IME on Firefox or WebKit.

### 1.6 Measured: the attacks before and after

Keys typed (8, at 40 ms; 20 for the re-grab) after a hostile app's script acts, the user having
clicked into the terminal on the left (`focus-guard.spec.ts`, its `KEYS` lines). "Before" is this
branch's base with the same spec; each cell is the keys the frame that should get none read,
before → after. "Refused": the browser did not let the move happen.

| The app's script | Chromium | Firefox | WebKit |
|---|---|---|---|
| A hidden app focuses itself | refused | refused | 8 → 0 |
| Pushes the keys into a hidden terminal (`top.frames[i].focus()`) | 0, the typing lost → 0, a note | refused | refused |
| Pushes the keys into a hidden app | 8 → 0 | refused | 8 → 0 |
| The same, the keys on a dashboard button | 8 → 0 | 0 → 0 | 8 → 0 |
| A shown app focuses itself | 8 → 0 | 8 → 0 | 8 → 0 |
| `parent.focus()` (its own connection frame) | 8 → 0 | 8 → 0 | 8 → 0 |
| `top.focus()`, then focuses itself | 8 → 0 | 8 → 0 | 8 → 0 |
| Takes the keys again on every blur | 20 → 0, tab closed | 20 → 0, tab closed | 20 → 0, tab closed |
| Tab, Shift+Tab out of the app (6 presses) | 6 into the terminal → 0 | 6 → 0 | 6 → 0 |

After a strike the keys are in the Workspace, so the user's own typing reaches no terminal until
they click back in: the spec asserts that no frame reads it, and that a click back into the
terminal types there.
