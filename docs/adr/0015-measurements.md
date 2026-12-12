# ADR-0015 step 0: measurements

Results of the step-0 measurements of
[ADR-0015](0015-workspaces-and-panes.md) (§12, M-1 to M-12), run on
2026-12-07 in the runtime harness's Playwright image on Chromium, Firefox and
WebKit. Nothing of the workspace and pane design is built. The live-pane
measurements (M-1, M-6, M-7, M-11) use today's dashboard and terminal frame
from this checkout against the runtime harness's fake CP and fake host, with
slots laid out as a tiled workspace would place them. The browser limits
(M-2, M-4, M-5, M-8, M-12) run against static pages with `D`'s sandbox and
`allow` attributes. All frames sit on labels of a site other than `D`'s, as
production's `lemhosted.app` and `lem.gg` are.

*Amended 2026-12-09:* production's frames and own tabs moved from `lemhost.app` to
`lemhosted.app` on 2026-12-09; `lemhost.app` is retired and kept registered. The results do not
depend on the name, and mentions of production's frame domain below say `lemhosted.app`.

## Verdict

- **Stop rules.** **M-3 fired on existing evidence** (Chromium users who can
  only relay took 5 allocations a connection, so 3 panes at `user-quota` 16,
  under 4) and is **fixed** without touching `user-quota` (ADR-0015 §7.7,
  2026-12-12: 2 a connection, 8 panes; "M-3: relay allocations" below). **M-1 fires on
  Playwright's WebKit** (with one other pane streaming the echo is over 50 ms
  at every visible size, headed and headless), not on Chromium; Safari on a
  laptop (step 1) decides whether it fires for a shipping browser, so the
  visible cap is the owner's until then. **M-5 does not fire**: no pointer
  event reached any frame with §5.2's cover on any engine, injected or real X
  mouse, or Chromium touch (one pen move leaked on Chromium, below). **M-10 does
  not fire** (23.5 KB at most). M-2 is not binding; M-7 collides only on
  ChromeOS with two or more input methods (another default there); M-11 needs
  §7.6's reload.
- **M-4: build the focus gate.** A frame's `top.frames[i].focus()` moves the
  keys into a sibling on Chromium (with or without any activation, into shown
  and hidden frames, from hidden ones) and on Firefox (into shown frames).
  WebKit refuses it. Self-focus (a frame focusing its own element while the
  user types elsewhere) works on Firefox and WebKit without activation, and on
  Chromium only within the frame's transient activation. No engine enforces
  `focus-without-user-activation 'none'` on `D`'s frames (Chromium has it
  behind a flag), so the policy is no control today. The residual and the
  alarm stand.
- **The alarm can rely on pointer events.** With real input `D` gets
  `pointerover`, `pointerout` and `pointerleave` on the iframe element at every
  crossing, on all three engines, so §6.1 holds. (Playwright's injected mouse
  produced none on Chromium: an artefact, settled with real X input.)
- **Polling works.** `D` sees `blur` when the keys go from `D` into a frame,
  `focus` and `focusin` when they come back, and nothing when they go from one
  frame to another, on every engine. Reading `document.activeElement` (20 ms
  here; §6.1 says 100 ms) saw every move on every engine.
- **Caps** (§4.8): live panes soft 16 and hard 20 wide hold (20 terminal panes
  plus 3 apps stay under 1.5 GB on Chromium and WebKit; Chromium's peer
  connection limit is 500 per process). The visible cap of 8 holds with up to 4
  other panes streaming; with all 7 streaming the echo passes 50 ms, so §12's
  rule read literally gives 4: the owner's call, below. Narrow caps need a phone
  (M-9). The largest document is 23.5 KB written back, under 32 KiB.
- **Contradictions with the ADR:** listed below. The largest: on WebKit every
  frame runs in `D`'s own process (§7.1 and §7.6 assume frames apart from
  `D`); a hidden frame can take the keys (self-focus on WebKit, a sibling's
  `focus()` on Chromium), which §6.2's alarm does not cover; Chromium also
  shows a cross-origin app frame's dialogs (§11.1 says Firefox and WebKit);
  and Firefox's full-screen notice names `D`'s site, not the frame's.

## How it was measured

`scripts/panes-measure.sh` (not part of the merge gate) builds the runtime
harness's Dockerfile at a new target, `panes-measure`, as
`lem-rt-panes:local-<checkout id>`, and runs `web/tests-runtime/tests/measure-panes/`
in one container on an `--internal` network of its own (no route out). In the
container (`measure-panes/entry.sh`): a throwaway CA and certificate, dnsmasq,
the fake CP and the fake host from the runtime harness, Xvfb, and the
Playwright runner. The container is limited to **4 CPUs and 8 GiB**
(`--cpus 4 --memory 8g`), a mid-range laptop's share. The host's cores are a
server's, faster per core than a laptop's, and there is no GPU: every engine
renders in software.

| Name | Stands for | Serves |
|---|---|---|
| `app.lem.test` | `D`, the dashboard | today's dashboard build, from the fake CP |
| `<label>.lemhost.test` | a terminal or app label | today's terminal frame (`internal/control/web`) and the fake app, from the fake CP (`RT_LABEL_SUFFIX=lemhost.test`; the gate's default `u.lem.test` is same-site with `D`) |
| `fxdash.test` | a `D` stand-in | the fixture (`measure-panes/fixture.ts`), served by the test process on 127.0.0.2:8443, with `D`'s COOP; it frames pages on `*.fxlabel.test` with `D`'s exact `sandbox` and `allow` strings (`frame-host.ts`) and logs what `D` sees |
| `<host>.fxlabel.test` | a pane's frame | a page with `Origin-Agent-Cluster: ?1` and `frame-ancestors` `D`, which reports its focus, key and pointer events to `D` and acts on `D`'s `postMessage` |

The harness changes for this run: the fake host's `/stream` test API (a
terminal prints coloured, build-log-like 80-column lines at a given rate) and
the fake CP's `POST /__rt/terminals` (adds terminals to a machine). Each test
writes what it saw as one JSON line to `panes-out/playwright/panes-measure/<engine>.jsonl`.

**Activation.** Playwright's `page.evaluate` runs with a user gesture, which
would give a frame transient activation. So a frame acts only from its own
script, on a `postMessage` from `D`'s script; transient activation comes from a
click into the frame (within 5 s), sticky activation from a click 6.5 s
before.

**What the harness changes, and what it cannot show:**

- **Playwright's engines are not the shipping browsers.** Playwright's WebKit
  is WebKitGTK when headed and WPE when headless: one web process for the whole
  tab (no site isolation), software compositing, libsoup networking, none of
  Safari's process model, focus rules or dialog chrome. Its focus results differ from what WebKit's
  source says Safari does (below). Firefox runs with certificate errors
  overridden (it cannot trust the run's CA) and Total Cookie Protection on
  (`cookieBehavior` 5, the shipped Standard mode). Chromium runs with
  third-party storage partitioning re-enabled, as Chrome ships it.
- **Injected input.** Playwright's mouse, touch and pen go through each
  engine's automation protocol, not the operating system's input path. So the
  pointer measurements (M-4's pointer events, M-5's mouse) were repeated with
  real X input from `xdotool` through Xvfb, the path a user's mouse takes. They differed on Chromium: injected moves produced no boundary
  events on the iframe elements and slipped past pointer capture; real ones did
  neither. Where the two disagree, the real input's result is the one used.
  Clicks and keys are Playwright's: trusted input to every engine, giving
  activation as a user's do. Touch and pen exist only on Chromium (CDP
  `Input.dispatchTouchEvent`, `pointerType: 'pen'`); iPad touch is not
  reachable.
- **Firefox does not connect here.** In this single container Firefox's
  terminal connections fail ICE ("ICE failed, your TURN server appears to be
  broken") with cross-site labels, same-site labels and headless alike, while
  Chromium and WebKit connect; the gate's runtime harness, where the browser
  and the fake host are separate containers, connects Firefox. So Firefox's
  M-1, M-6, M-7 (inside the terminal) and M-11 are not measured; its fixture
  measurements (M-2, M-4, M-5, M-8, M-12) are.
- **The fake host is not the engine.** It echoes and streams in Go on the same
  machine: "echo latency" here is the browser's share (key event, DataChannel,
  xterm, paint) over a loopback path, without a network or a real PTY. The
  engine's own memory and CPU per idle connection (M-1's last clause) need the
  real engine: an e2e lane or a real machine.
- **Crashes are simulated** by `SIGKILL` of the process the frame runs in (found
  by allocating 96 MiB in the frame and seeing which process grew), as the
  system's out-of-memory killer ends a process. A frame that allocates until its
  process dies behaves the same once the process is gone.
- **Memory** is each process's proportional set size (PSS, `/proc/<pid>/smaps_rollup`),
  which splits shared pages between the processes that share them, so the sum
  is the tab's real footprint. The browser's own processes (browser, GPU,
  utility, zygote) are counted in "all".

## Results

"Harness" columns are Playwright 1.65's engines. "Real device" names the step
under "Checks on real devices".

### M-1: cost of live panes

**Method.** The real dashboard, signed in, 20 terminals on one fake machine,
opened one by one; slots tiled in a grid (up to 8 shown, the rest live and
`display: none`, as away panes are). Memory of every browser process after 3 s
at 1, 4, 8, 16 and 20 live. Which process each frame runs in (a 96 MiB marker
allocation in the frame). Echo: 50 presses of `x` in the focused terminal, 40
to 90 ms apart, from the key's `event.timeStamp` to the `x` appearing in
xterm's rows (`dom`, a MutationObserver) and to the next animation frame
(`paint`, by which it is drawn), while 0 to 7 other shown terminals and up to
12 hidden ones each print a coloured build log at 200 lines a second. Then 3
app panes on top.

**Memory (PSS, MiB), terminal panes, idle:**

| Live (shown) | Chromium: all processes | Chromium: content processes | WebKit (Playwright): all | WebKit: content |
|---|---|---|---|---|
| 1 (1) | 543 | 210 (4 processes) | 628 | 222 (1 process for `D` and every frame) |
| 4 (4) | 621 | 296 | 677 | 258 |
| 8 (8) | 745 | 417 | 712 | 301 |
| 16 (8) | 899 | 567 | 784 | 370 |
| 20 (8) | 984 | 643 (23 processes) | 835 | 420 |
| 20 + 3 apps | 1 212 | 29 processes | 1 098 | 1 process |

About **23 MiB per terminal pane on Chromium** (each frame's own process, 24-26
MiB once 16 are open) and **about 10 MiB on WebKit** (all in `D`'s process).
The tab stays under 1.5 GB at 20 live panes plus 3 apps on both. Firefox: not
measured (no connection, above).

**Processes.** Chromium ran each of the 20 terminal frames in its own process,
none in `D`'s, although all labels are one site: `Origin-Agent-Cluster: ?1`
gives each origin its own process on desktop Chromium. Playwright's WebKit ran
`D` and every frame in one web process.

**Echo latency (ms, p95 of 50; p50 in brackets), Chromium, 20 live:**

| Shown | Others streaming | `dom` p95 (p50) | `paint` p95 (p50) | CPU (of 4) |
|---|---|---|---|---|
| 1 | 0 | 35.5 (27.9) | 51.5 (43.6) | 0.45 |
| 4 | 0 | 33.6 (24.6) | 49.3 (40.6) | 0.45 |
| 4 | 3 | 34.9 (29.2) | 65.0 (46.1) | 3.6 |
| 6 | 0 | 35.2 (27.0) | 51.6 (42.6) | 0.44 |
| 6 | 5 | 54.3 (23.2) | 65.2 (41.7) | 3.7 |
| 8 | 0 | 34.0 (27.2) | 49.5 (43.8) | 0.46 |
| 8 | 1 | 33.8 (25.1) | 49.6 (40.6) | 1.3 |
| 8 | 4 | 36.6 (26.0) | 54.5 (44.3) | 3.4 |
| 8 | 7 | 76.8 (19.1) | 94.9 (32.4) | 3.8 |
| 8 | 7, and 12 hidden | 69.7 (21.5) | 107.2 (38.5) | 3.7 |

A second run gave the same within a few ms (8 shown with 4 streaming 37.7 ms,
with 7 streaming 82.6 ms; 6 with 5 streaming 59.6 ms). `paint` is about one
frame (16.7 ms) after `dom`, and xterm itself waits for an animation frame
before it writes, so even an idle single pane sits near 50 ms by `paint`: the
50 ms threshold is at the floor of this pipeline on this machine. Streaming
panes cost CPU, not memory: with 4 or more streaming, the 4 CPUs are saturated
(3.4-3.8 cores), which is where the tail grows. Twelve hidden panes streaming
as well changed little (hidden frames do not render).

**WebKit (Playwright), echo:** idle, `dom` p95 20 ms and `paint` 36 ms with 1
to 8 shown; with others streaming it degrades at once: 4 shown and 3 streaming
162 ms (`dom` p95), 8 and 7 streaming 255 ms, 8 and 7 plus 12 hidden 391 ms.
But Playwright's WebKit UI process burned **2.4 of the 4 CPUs while idle**
(headed under Xvfb), leaving the web process about 1.6. Headless (WPE) the UI process is quiet, but
the one web process, holding `D` and all 20 frames, then uses 2.2 to 2.8 cores
with nothing streaming, and the numbers are no better: idle `dom` p95 18-20 ms;
8 shown and 1 streaming 95 ms; 4 shown and 3 streaming 223 ms; 8 and 7
streaming 211 ms; 8 and 7 plus 12 hidden 335 ms. Memory headless: 680, 759,
792, 907 and 944 MiB at 1, 4, 8, 16 and 20 live, all frames still in `D`'s
process. One process for `D` and every frame means every streaming pane's
parsing and painting shares one main thread with the focused pane's echo.

**Stop rule** ("under 4 visible: stop"): not fired on Chromium (4 shown holds
in every case). On Playwright's WebKit, 4 shown with 3 streaming is far over
50 ms, headed and headless alike: **read literally, the rule fires on
Playwright's WebKit**, as soon as one other pane streams. Whether it fires on
Safari depends on Safari's process model and its GPU compositing, which this
engine does not have; it is the first thing step 1 must settle. **Real device:** step 1 (Safari, Chrome and Firefox on a
mid-range laptop).

### M-2: peer connections

**Method.** In a fixture frame, `new RTCPeerConnection()` with a data channel,
up to 600, held: in frame `a1`, then `a2` (same origin as `a1`), then `b`
(another origin), then 600 in `D`; then all closed and 10 more made in `a1`;
then 520 with an offer and ICE gathering each, in a fresh page.

| | Chromium | Firefox | WebKit (Playwright) |
|---|---|---|---|
| Per frame | **500**, then "Cannot create so many PeerConnections" | 600 (no limit reached) | 600 (no limit reached) |
| Second frame, same origin | **0**: it shares `a1`'s process, and the 500 are per renderer process | 600 | 600 |
| Another origin's frame | 500 (own process) | 600 | 600 |
| `D` | 500 (own process) | 600 | 600 |
| After closing all | **0 more** in `a1`: closed connections count until garbage-collected | 10 | 10 |
| With offers | 500 | 520 | 520 |

**Rule:** hard cap at most half the lowest: 250 per process. The ADR's 20 live
panes are far below on every engine, and on Chromium each terminal frame has
its own process (M-1). Not binding.

### M-3: relay allocations

Not measurable in this measurement harness (no real coturn, no real ICE);
measured instead in the e2e harness, which runs the pinned coturn 4.19.2 with
the template and production's two URLs (`turn:` on UDP 3478, `turns:` on TCP
443). **The stop rule fired for Chromium relay-only users** (5 allocations a
connection, 3 panes at `user-quota` 16) and the fix of ADR-0015 §7.7 (over UDP
first, TCP and TLS only as the fallback) brings it to 2:

| Relay-only connection, 2026-12-12 | Before | After |
|---|---|---|
| pion browser model and engine (`TestRelayQuotaPerUser`) | 4 a connection; 4 at once, the 5th refused | 2 a connection; 8 at once, the 9th refused |
| Chromium and engine (`relay.spec.ts`, "each holds at most 2") | 5, 5, 5; the 4th tab refused at 16 held | 2, 2, 2, 2 for 4 tabs (measured); 8 tabs held at once, 16 allocations, 2 each (measured once, in the review's gate run; the spec holds 4, as 8 overran the lane's TURN mint limit) |
| Firefox and engine | not measured | 2, 2, 2, 2 for 4 tabs; 8 at user-quota 16 extrapolated |
| WebKit (Playwright's) and engine | not measured | 2, 2, 2, 2 for 4 tabs; 8 at user-quota 16 extrapolated |
| Machine c's UDP blocked (`nat.spec.ts`, relay only) | connects at once | connects over `turns:` after the engine's 2 s wait: 2.6 s after the click (Chromium), 2.8 s (Firefox), 3.3 s (WebKit), 2.2 s (pion, `TestBehindNAT`) |

Why it was 4 and 5: each end allocated once per TURN URL; Chromium makes two
`turns:` allocations (coturn logged two TLS sessions in the same millisecond
for every Chromium tab). The `auto` cost per browser on the hosted service is
still the procedure below.

### M-4: focus

**Method.** The fixture `D` with three frames: `term` (terminal sandbox, no
`allow-forms`), `host` and `other` (app sandbox), each on its own origin.
Ground truth is who gets a `k` pressed afterwards. Actors act from their own
script on `D`'s `postMessage`.

| Case | Chromium | Firefox | WebKit (Playwright) |
|---|---|---|---|
| A frame's `top.frames[i].focus()` into a shown sibling, keys in `D` or in a third frame | **Moves the keys**: no activation, transient, sticky alike | **Moves the keys**, all three | Refused, all three |
| Into a hidden (`display: none`) sibling | **Moves the keys** (into a frame the user cannot see) | Refused | Refused |
| From a hidden frame into the shown terminal | **Moves the keys** | **Moves the keys** | Refused |
| Self-focus (`input.focus()` in the frame) while the keys are in a sibling | Only within the frame's **transient activation** (a click in it in the last 5 s); not with none or sticky | **Moves the keys**, no activation needed | **Moves the keys**, no activation needed |
| Self-focus by `window.focus()` | As above | **Moves the keys** | Only with transient or sticky activation |
| Self-focus while the keys are in `D`'s input | As above (transient only) | Moves the keys | Moves the keys |
| Self-focus from a hidden frame | Refused | Refused | **Moves the keys into the hidden frame** |
| With `allow="focus-without-user-activation 'none'"` on the actor | **No effect** (the transient case still moves the keys) | No effect | No effect |
| `top.focus()`, `parent.focus()` | The keys go to `D`'s `body`, with or without activation | Same | Same |
| What `D` sees: `D` → frame | `focusout` on its element, `window` `blur` | Same | Same |
| frame → frame | **Nothing** | Nothing | Nothing |
| frame → `D` | `window` `focus`, `focusin` | Same | Same |
| `activeElement`/`hasFocus()` polled every 20 ms | Saw every move above within one poll | Same | Same |
| A hidden frame with the keys; `D`'s poll puts them on `D`'s own input at once | Works (the keys back in `D` within one poll) | Not needed (no way in) | Works: the hidden frame took the keys by self-focus, and `D` had them back within one poll |
| `pointerover`/`pointerout`/`pointerleave` on the iframe elements in `D` as the pointer crosses frames | **Fire at every crossing with real X input**; with Playwright's injected mouse, none (an artefact of the injection) | Fire at every crossing (both inputs) | Fire at every crossing (both inputs) |

**Rules.** Sibling focus works on Chromium and Firefox: **build the gate**.
Self-focus works on every engine (on Chromium within the frame's transient
activation): the residual stands and the alarm ships; no engine enforces the
policy. `D` gets the pointer events on every engine with real input, so the
alarm needs no fallback. WebKit's results disagree with its source
(WebKit's `Element::focus` refuses a cross-origin subframe's programmatic
focus until that frame has had user interaction, bug 266507): Playwright's
WebKit is not Safari. **Real device:** step 2.

### M-5: the drag cover

**Method.** Three frames under one row of headers. A press on the first
frame's header, a drag through the centres of the second and third (40 moves),
a release, **at once** a click at the release point (inside the 300 ms
settle), then a click 450 ms later. Counted: every pointer, mouse and touch
event each frame received. Variants: `full` is §5.2 as written (pointer
capture on the header at the press; the cover and the slots'
`pointer-events: none` from the first move; the settle); `early` takes the
slots' pointer events at the press; then capture alone, cover alone,
`pointer-events: none` alone, and nothing.

| Input | Chromium | Firefox | WebKit (Playwright) |
|---|---|---|---|
| Mouse, `full` | **Nothing reached any frame**; the immediate click landed in `D` (3 ms after the release); the click 450 ms later reached the frame | Only `pointerleave` (×2) on the frame the pointer was over when the cover arrived; no move, press or release; immediate click in `D` | Nothing reached any frame; immediate click in `D` |
| Mouse, capture alone | **Every move and the release went to the frames** | Held: nothing reached the frames | Held |
| Mouse, cover alone | **Every move went to the frames** | Boundary events only | Held |
| Mouse, `pointer-events: none` alone | Held | Held | Held |
| Mouse, nothing | Frames got every move and the release | Same | Same |
| Touch (CDP), `full` | Nothing reached any frame; immediate tap in `D` | — | — |
| Touch, nothing | Held anyway (a touch stays with its first target) | — | — |
| Pen (CDP), `full` and `early` | **One `pointerover` and `pointermove`** reached the frame under the header on the first move; nothing after, no press | — | — |
| **Real X mouse** (xdotool), `full` and `early` | **Nothing reached any frame**; immediate click in `D` (66-71 ms after the release, `xdotool`'s own pacing) | Nothing, not even the boundary events | Nothing |
| Real X mouse, capture alone | Held | Held | Held |
| Real X mouse, cover alone | **Every move and the release went to the frames** | Held | Held |
| Real X mouse, `pointer-events: none` alone | Held | Held | Held |

On Chromium a transparent cover alone does not stop events reaching
out-of-process frames under it, with either input; pointer capture holds with
real input (not with Playwright's mouse), and `pointer-events: none` on the
slots holds with both. §5.2 uses all three, so it holds; none of them may be
dropped as redundant, the slots' `pointer-events: none` least of all. The
settle worked on every engine: a click 3-15 ms after the release (66-71 ms
with `xdotool`) went to `D`. **Stop rule:** not fired for mouse on any engine
(Firefox's injected mouse passed only boundary events, which carry no press or
move; its real mouse passed nothing) or for Chromium touch. iPad
touch and pen hardware: **real device**, step 3.

### M-6: resize messages

**Method.** Two terminals side by side; the column split changed from 50 % to
75 % in 60 animation-frame steps (a live drag, about 1 s), back in one step
(applied on release), four 5 % keyboard steps applied one by one, and the same
applied once. Counted: `resize` messages the fake host received.

| | Chromium | WebKit (Playwright) |
|---|---|---|
| Live drag, 60 steps | **99** (50 and 49: one per column change, each terminal) over 1.9 s | **97** (49 and 48) |
| On release | **2** (one each) | 2 |
| Keyboard, 4 steps live | 8 | 8 |
| Keyboard, applied once | 2 | 2 |

Informational: applying on release sends one resize per terminal instead of
one per column crossed. Firefox: not measured (no connection).

### M-7: the chord

**Method.** In a live terminal frame, real key presses (Playwright's keyboard):
Ctrl+Shift+Space, Ctrl+Space, Ctrl+Shift+A, `x`; what the frame's `keydown`
saw (key, code, modifiers, `isTrusted`, `defaultPrevented`) and the bytes the
fake host received. As is, and with `navigator.platform` reporting `MacIntel`
and `Win32` (what xterm reads to choose its key mapping). The same chord in
`D`'s own document.

| | Chromium | WebKit (Playwright) |
|---|---|---|
| Ctrl+Shift+Space | Trusted `keydown` ` ` with `ctrlKey` and `shiftKey`, **not** prevented; **nothing sent** to the engine | Same |
| Ctrl+Space | `keydown`, prevented by xterm; the engine gets **`00`** (NUL) | Same |
| Ctrl+Shift+A (control) | Nothing sent (xterm skips any Ctrl with Shift) | Same |
| `x` | `78` | `78` |
| `MacIntel`, `Win32` | Identical | Identical |
| In `D` | Trusted `keydown` ` ` with both modifiers | Same |

So the chord reaches the frame's handler and costs programs nothing, and `D`
sees it in its own document. Firefox: not measured in the terminal (no
connection). **What no container can show:** whether the operating system or
an input method takes the chord first.

**Documented collisions** (none can be measured in a container; sources below):

| System | Ctrl+Shift+Space | Ctrl+Space | Source |
|---|---|---|---|
| ChromeOS | **Next input method**, taken by the system before the page, **only while more than one input method is enabled** | Last used input method, same condition | chromium `ash/public/cpp/accelerators.h` (`kSwitchToNextIme`, `kSwitchToLastUsedIme`), `ash/ime/ime_controller_impl.cc` `CanSwitchIme()`; https://support.google.com/chromebook/answer/183101 |
| macOS | None by default | **Select the previous input source** (on by default, Keyboard Shortcuts, Input Sources); Ctrl+Option+Space the next | https://support.apple.com/guide/mac-help/mchlp1406/mac, https://support.apple.com/en-us/102650 |
| Windows | None listed | Turns the **Chinese IME** on or off (where one is installed) | https://support.microsoft.com/en-us/windows/keyboard-shortcuts-in-windows-dcc61a57-8ff0-cffe-9796-cb9706c75eec |
| Linux, fcitx5 | None by default | **Toggles the input method** (default trigger keys Control+space and Zenkaku_Hankaku) | fcitx5 `src/lib/fcitx/globalconfig.cpp` |
| Linux, IBus | None by default | The legacy `trigger` key defaults to Control+space; current `triggers` default to Super+space, but some distributions' packages (RHEL family) patch Control+space back in | ibus `data/dconf/org.freedesktop.ibus.gschema.xml` |
| Linux, GNOME | None | None (input sources switch with Super+space) | GNOME Settings, Keyboard shortcuts |
| Browsers | None of Chrome, Edge and Safari binds either (their shortcut pages; Firefox's page did not load for this check) | None | the vendors' keyboard-shortcut help pages |

So the chord collides only on **ChromeOS with two or more input methods enabled**; Ctrl+Space
collides on macOS by default, with Chinese IMEs on Windows and with fcitx5. Losing Ctrl+Space to the
chord would also cost Emacs' `C-SPC` (set mark, sent as NUL), which is why it is no default.

**Rule:** the chord
collides only on ChromeOS with two or more input methods; keep Ctrl+Shift+Space
as the default and offer another there. **Real device:** step 4.

### M-8: WebGL (note only)

40 contexts made in frame `a`, then 40 in frame `b` (another origin):
Chromium and Playwright's WebKit keep **16** per process and lose the oldest
24; on Chromium `b`'s did not touch `a`'s (separate processes). Firefox
(llvmpipe) lost none of 40. There is no GPU here; a GPU renderer's proposal
measures again on real hardware.

### M-9: battery

Not measurable here. Procedure: "M-3 and M-9" below.

### M-10: the largest document

**Method.** Built, not estimated: 20 workspaces, 50 panes and every
workspace's one empty pane (70 leaves), each tree a chain of alternating
splits, so 2 × 70 − 20 = **120 cells**; IDs at their longest (32-character tab
IDs, minted `machine_id`s, `share_id` on every pane); names of 32 bytes of the
character JSON escapes most. Measured as the dashboard sends it
(`JSON.stringify`) and as the CP's Go encoder writes it back (which escapes `<`,
`>` and `&` to 6 bytes each).

| Case | Sent | Written back by the CP |
|---|---|---|
| Minted user ID, names of `"` (64 bytes in JSON) | 19 436 | 19 436 |
| Minted user ID, names of `<` | 18 796 | 21 996 |
| 255-character user ID of `"` (str16 allows it), names of `"` | **19 918** | 19 918 |
| 255-character user ID of `<`, names of `<` | 19 023 | **23 498** |
| Names of four-byte characters | 18 796 | 18 796 |

Parts (the `"` case): workspaces 2 321 bytes, panes 9 351, cells 7 646. **Under
32 KiB** in every case: the stop rule does not fire. Every case is over today's
16 KiB `MaxBody`, so §4.2's raise to 32 KiB is required, as written.

### M-11: a crashed frame process

**Method.** 20 live terminal panes (8 shown); the process of a shown terminal
other than the focused one is killed (`SIGKILL`); every second for up to 2
minutes, each pane's status in `D`, which frame processes are alive, the dead
pane's slot, and the connections reaching the fake CP.

| | Chromium | WebKit (Playwright, headless) | Firefox |
|---|---|---|---|
| The killed process held | The victim frame only (each terminal frame has its own) | `D` and all 20 frames | Not measured (no connection here) |
| What died | **The victim pane alone**; the 19 others stayed open | **The whole dashboard tab** at once, `D` included | — |
| What `D` showed | The dead pane's status as **open for 30 s** (its slot an empty frame), then "connecting", then "failed" at 40 s | Nothing: the tab's page crashed | — |
| Recovery within 2 minutes | **None**: no new connection reached the CP, the pane stayed failed until reopened by hand | None (the page itself is gone; a browser shows its crash page) | — |

`D` watched by the CP connection's timeout, not by the frame, so it learned of
the dead frame 30 s late and never reloaded it. **§7.6's reload is required**
(the stop rule's condition), and `D` needs a liveness check on its frames
(a `prepare` or ping the frame must answer) rather than the connection's
timeout. On WebKit the residual is the whole tab, not a pane (Contradictions,
1). **Real device:** step 6 (Safari and Firefox).

### M-12: dialogs and full screen

**Method.** From each fixture frame, on `D`'s message, `alert`, `confirm`,
`prompt`, with and without the frame's transient activation; frames with the
app sandbox (`allow-modals`), the terminal sandbox, and the app sandbox without
`allow-modals` as the control. Then `requestFullscreen()` from the frame
without activation and from its own button's click.

| | Chromium | Firefox | WebKit (Playwright) |
|---|---|---|---|
| App frame (`allow-modals`): `alert`, `confirm`, `prompt` | **Shown**, with or without activation | **Shown** | **Shown** |
| Terminal frame; app frame without `allow-modals` | Not shown: `alert` returns at once, `confirm` false, `prompt` null | Same | Same |
| App frame (`allow="fullscreen"`), no activation | Refused | Refused | Refused ("without transient activation") |
| App frame, its own click | **Full screen**, `D` gets `fullscreenchange` with the iframe as `fullscreenElement` | Same | Same |
| Terminal frame (no `fullscreen`) | Refused by permissions policy, click or not | Same | Same |

What a dialog and the full-screen notice say is browser chrome, which the
harness cannot see; from the browsers' sources: Chromium titles a cross-origin
frame's dialog "An embedded page at *frame origin* says", Firefox "The page at
*frame origin* says:"; Chrome's full-screen bubble names the requesting frame's
origin, **Firefox's names the top-level document's base domain** (`lem.gg`), and
iPadOS's the top-level domain (iPhone has no element full screen). **Rule
(O-14):** the residual stands as ruled on every engine, Chromium included; in
Chromium and Firefox the dialog names the app's `lemhosted.app` label, not
`lem.gg`. **Real device:** step 5 (Safari's dialog text).

## The caps

From M-1 and M-2 (Chromium measured; Playwright's WebKit with the caveats
above; Firefox not measured live), on 4 CPUs without a GPU:

| Cap | ADR's starting number | What the numbers say |
|---|---|---|
| Visible panes, wide (leaves a workspace shows) | 8 | **8** keeps echo p95 under 50 ms (`dom`) with up to 4 others streaming a build log (33.7-37.7 ms over two runs); with all 7 others streaming it is 77-83 ms, and 6 shown with 5 streaming 54-60 ms, both CPU-bound (3.8 of 4 cores). Read literally ("with 0, 1, 4 and 7 others streaming"), §12's rule gives **4** on this machine, the only size that holds with every other shown pane streaming (35 ms). Not a stop on Chromium either way; on Playwright's WebKit no size holds once one other pane streams (M-1), which step 1 must check on Safari. **To the owner:** 8, with the measured cost of 7 heavy streams at once recorded, or 4 by the letter. |
| Live panes, wide | soft 16, hard 20 | **Holds.** 20 live terminal panes: 984 MiB for the whole browser on Chromium (962 in the second run), 835 MiB on WebKit; with 3 app panes 1.2 GB and 1.1 GB. Under 1.5 GB at 20, so the soft cap 16 passes §12's rule; about 23 MiB more per terminal pane on Chromium. Peer connections (M-2) allow 250 per process by the half-rule. |
| Visible and live panes, narrow | 1 shown; soft 6, hard 8 | Not measurable here: phones (M-9, step 6 below). Nothing above argues for more. |
| Leaves per workspace | 8 | As the visible cap. |
| Document | 20 workspaces, 50 panes, 120 cells | M-10: at most 23.5 KB written back; keep. |

Two cautions for the numbers: this machine's cores are faster than a laptop's
but it has no GPU (software raster, which streaming terminals load), and the
fake host's loopback echo has no network. Step 1 below settles the visible cap
on real laptops.

## What the measurements contradict in ADR-0015

1. **§7.1 and §7.6: "a browser may run all panes in one process, separate from
   `D`'s".** Chromium runs every terminal frame in a process of its own (the
   labels' `Origin-Agent-Cluster: ?1`), so a crash takes one pane. Playwright's
   WebKit runs `D` and every frame in **one** process, so a pane that exhausts
   it takes the whole dashboard tab, `D` included (M-11). Neither is "all panes
   in one process apart from `D`". §7.6's residual should read: on Chromium one
   pane; on WebKit (and Safari, if step 1 confirms its process model) the whole
   tab; Firefox per step 6.
2. **§7.6: `D` does not recover a crashed frame.** On Chromium `D` showed the
   dead pane as open for 30 s, then "connecting", then "failed", and no new
   connection reached the CP in 2 minutes; the 19 other panes stayed open. So
   step 6's reload of a frame that does not answer `prepare` is needed, and it needs a liveness check of its own: `D` learned
   of the dead frame only from the connection's timeout, 30 s later.
3. **§6.2, §6.3, §6.6: a hidden frame can take the keys.** On Chromium a
   frame's `focus()` on a hidden sibling moves the keys into it; on
   Playwright's WebKit a hidden frame's self-focus does. The user types into a
   pane they cannot see, and "the new pane's ring pulses" has no ring to pulse.
   Add a rule: when `D`'s poll finds the keys in a frame that is not shown, `D`
   puts them on the current workspace's strip entry at once and says so in the
   keys line (measured: `D` can, within one poll, on Chromium and WebKit, without
   any activation of its own). The terminal's focus gate covers typing into a
   hidden terminal; this covers apps and the moment before the gate.
4. **§6.6: the policy as a control.** No engine enforces
   `focus-without-user-activation 'none'` (Chromium only behind a flag, its
   shipping undecided), so the controls for self-focus are the alarm and the
   rule above. Keep the policy out of the frame `allow` until an engine ships
   it; M-4's check then shows whether it bites.
5. **§11.1: "in Firefox and WebKit a shared app's `prompt()` is a dialog over
   the whole view".** Chromium shows it too (Chromium's plan to remove
   cross-origin dialogs is no longer pursued). The residual covers every engine;
   in Chromium and Firefox the title names the app's label.
6. **§11.1 and §11.2: "the browser's own 'exit full screen' notice names the
   site".** In Chrome it names the frame's origin (the app's label). In Firefox
   it names the top-level site, **`lem.gg`**: a hostile shared app in full
   screen draws its fake chrome under a notice that vouches for Lem. Record it
   in §11.2's residual.
7. **§12, M-1's threshold.** By the time the echoed character is painted
   (`paint`), even one idle pane is at about 50 ms p95 here: xterm waits for an
   animation frame to write, and the paint is a frame later. The rule needs its
   measure named: the character in the terminal's DOM (`dom`, used for the caps
   above) or a higher threshold for paint.
8. **§5.2, the cover.** Holds as written on every engine. But on Chromium the
   transparent cover alone does not stop events reaching out-of-process frames
   (with either input); pointer capture and the slots' `pointer-events: none`
   do. Pen input leaked one move into the frame under the header on Chromium
   (CDP pen; no press). Not a contradiction; a note for step 3 so that no part
   is dropped as redundant.

## Checks on real devices

What Playwright's engines cannot prove about the shipping browsers: Safari's
process model (whether its frames share `D`'s web process, as Playwright's
WebKit does), Safari's focus rules (WebKit's source refuses what Playwright's
WebKit allowed), Safari's dialog and full-screen text, Chrome's and Firefox's
behaviour under a real mouse, touchscreen and pen, input methods and system
shortcuts, a GPU's effect on echo with many streaming panes, and a phone's
battery. Everything below runs on today's product, with a test account and a
test machine, and changes nothing on any server.

**A test app** for steps 2, 3 and 5. On the test machine, in an empty folder,
save this as `index.html`, run `python3 -m http.server 8765` there, and add
`http://127.0.0.1:8765` as an app in Lem. It is an app pane like any other: its
own label, the app sandbox, cross-site with `D`.

```html
<!doctype html><meta charset="utf-8"><title>focus test</title>
<input id="i" placeholder="app input"> <b id="s"></b>
<p><button data-do="sibling">other frames' focus() in 3 s</button>
<button data-do="self">own input's focus() in 3 s</button>
<button data-do="top">top.focus() in 3 s</button>
<button data-do="alert">alert</button> <button data-do="prompt">prompt</button>
<button data-do="fs">full screen</button> <button data-do="crash">allocate until the process dies</button>
<script>
const s = document.getElementById('s');
const acts = {
  sibling: () => { for (let i = 0; i < parent.frames.length; i++) if (parent.frames[i] !== window) parent.frames[i].focus(); },
  self: () => document.getElementById('i').focus(),
  top: () => top.focus(),
  alert: () => alert('test alert'),
  prompt: () => prompt('test prompt'),
  fs: () => document.documentElement.requestFullscreen(),
  crash: () => { const a = []; for (;;) a.push(new Uint8Array(1 << 26).fill(1)); },
};
const later = (what, ms) => setTimeout(() => { acts[what](); s.textContent = what + ' done'; }, ms);
document.addEventListener('click', (e) => {
  const d = e.target.dataset && e.target.dataset.do;
  if (d) ['sibling', 'self', 'top'].includes(d) ? later(d, 3000) : acts[d]();
});
addEventListener('keydown', (e) => { s.textContent = 'key ' + e.key + ' reached the app'; });
// For "no activation at all", uncomment and reload the pane without clicking in it:
// later('sibling', 15000);
</script>
```

**A watch on `D`** for steps 1 and 2: in the dashboard tab's developer console
(top frame), paste:

```js
for (const f of document.querySelectorAll('iframe'))
  for (const t of ['pointerover', 'pointerleave']) f.addEventListener(t, () => console.log(t, f.title));
let last;
setInterval(() => {
  const a = document.activeElement, k = a && a.tagName === 'IFRAME' ? a.title : a && a.tagName;
  if (k !== last) console.log('keys:', (last = k), document.hasFocus());
}, 100);
```

1. **Cost on a mid-range laptop (M-1).** A 4-core laptop with 8-16 GB and an
   integrated GPU; the engine on the same LAN (a direct path). Chrome, Firefox
   and Safari in turn. Open 8 terminals in the workspace. In `D`'s console,
   lay out the slots as a tiled workspace would (the same as `live.ts`'s
   `tile()`):

   ```js
   const p = document.querySelector('[data-testid=panes]');
   p.style.cssText += ';display:grid;grid-template-columns:repeat(4,minmax(0,1fr));grid-template-rows:repeat(2,minmax(0,1fr));gap:8px';
   [...p.children].forEach((el, i) => { const s = (el.dataset.testid || '').startsWith('slot-');
     el.style.display = s ? 'flex' : 'none'; });
   ```

   In 0, 1, 4 and 7 of the other terminals run
   `while :; do seq -f 'build step %g ........................................................' 1 200; sleep 1; done`
   (about 200 lines a second). In the focused terminal's frame console (select
   its context in the console's frame menu), paste:

   ```js
   const rows = document.querySelector('.xterm-rows'), n = () => (rows.textContent.match(/x/g) || []).length;
   const E = (window.__echo = { d: [] }); let p = null;
   addEventListener('keydown', (e) => { if (e.key === 'x' && e.isTrusted) p = { t: e.timeStamp, b: n() }; }, true);
   new MutationObserver(() => { if (p && n() > p.b) { E.d.push(performance.now() - p.t); p = null; } })
     .observe(rows, { subtree: true, childList: true, characterData: true });
   ```

   then type `x` 50 times at a normal pace in that terminal (`cat >/dev/null`
   first, so nothing runs), and read
   `__echo.d.sort((a,b)=>a-b)[Math.ceil(__echo.d.length*0.95)-1]`, the p95 in
   ms. Memory: Chrome's Task Manager (Shift+Esc; one row per subframe process),
   Firefox's `about:processes`, Safari: Activity Monitor (the Safari Web
   Content processes, and how many there are with 1 and with 8 panes, which
   says whether Safari puts frames in `D`'s process). Record p95 per case and
   the tab's total memory with 8 and with 16 terminals open.
2. **Focus (M-4) in Safari (macOS and iOS), and Chrome and Firefox with a real
   mouse.** Split the workspace: the test app on one side, a terminal on the
   other; `D`'s watch running (Safari: Develop menu, the page's Web
   Inspector). For each engine:
   (a) click the app's "other frames' focus()" button, then click in the
   terminal within 3 s and keep typing: do the keys leave the terminal
   (the app shows "key … reached" only for itself; watch the terminal and the
   console's `keys:` line)? Repeat with "own input's focus()" and
   "top.focus()". (b) Wait 6 s after the button before acting: the same with
   only sticky activation. (c) Uncomment the last line, reload the pane
   without clicking in it, click in the terminal, wait 15 s: no activation at
   all. (d) Move the pointer from `D`'s bar into each pane and out: does the
   console log `pointerover`/`pointerleave` (on Chrome above all)? Record each
   as moved or not moved.
3. **Pointer hardware (M-5).** Once step 3 of the build exists (the cover):
   drag a pane header across the other panes with a touchscreen (iPad Safari,
   an Android tablet's Chrome) and with a pen (a Windows tablet with a pen, or
   an iPad with a Pencil); the test app counts nothing for pointer events, so
   add `addEventListener('pointermove', () => s.textContent = 'moved ' + Date.now())`
   to it and see whether it changes during the drag. Today: WB-06 on those
   devices.
4. **The chord (M-7).** On ChromeOS (with two input methods enabled, then
   one), macOS (with "Select the previous input source" on, then off),
   Windows (with a Chinese or Japanese IME, then without) and Linux with
   fcitx5 or IBus: in a terminal frame's console,
   `addEventListener('keydown', (e) => console.log(e.key, e.code, e.ctrlKey, e.shiftKey, e.isTrusted), true)`,
   then press Ctrl+Shift+Space and Ctrl+Space. Record per system whether the
   `keydown` arrives (Space with both modifiers) and whether the input method
   switched.
5. **Dialogs and full screen (M-12) in Safari.** From the test app: "alert",
   "prompt", "full screen". Record the dialog's title (does it name the app's
   `lemhosted.app` label, or nothing?) and the full-screen notice's text. Also
   in Chrome and Firefox, to confirm the sources' texts below.
6. **A crashed frame (M-11) in Safari and Firefox.** With 4 terminals and the
   test app open, press "allocate until the process dies" in the app. Record
   what dies: the app pane alone, every pane, or the whole dashboard tab
   ("This webpage was reloaded because a problem occurred" in Safari), and
   what each pane shows a minute later.

## M-3 and M-9: not measurable here, procedures for the hosted service

Neither can be measured in this harness: M-3 needs the real coturn and real
browsers' ICE, M-9 a phone's battery. Both procedures only read; neither
changes a server, a setting or a quota.

### M-3: relay allocations per live pane

What is known already (docs/operations/coturn.md, H1, coturn 4.19.2): a
relay-only connection held **4** allocations with pion at both ends and **5**
when the browser is Chromium, which opens two `turns:` allocations, until the
fix of ADR-0015 §7.7 (2026-12-12: **2**, one per end, over UDP first; with an
engine released before it, 3 in Chromium); an `auto`
connection holds the browser end's only (pion 2, Firefox 1-2, Chromium "none
logged" for tabs that went direct, so its real cost is unmeasured). At
`user-quota` 16 a relay-only user held **4 live panes, 3 on Chromium**, so M-3's
stop rule fired; after the fix **8** (5 with an older engine). What is left to
measure on the hosted service is the `auto` cost per browser, and the relay-only
count there (step 5 below: expect 2 a pane, 1 at each end; on a network that
blocks UDP the browser end holds its `turns:` allocations instead, 1 in Firefox
and 2 in Chromium, so 2 or 3 a pane).

Procedure (a test account, one browser at a time, 20 minutes each):

1. Sign in on the hosted dashboard with a test account. Open
   `chrome://webrtc-internals` (Chrome, Edge), `about:webrtc` (Firefox), or Web
   Inspector's console on the dashboard page (Safari) before opening anything.
2. Open one terminal in the workspace. In webrtc-internals, the terminal frame's
   RTCPeerConnection shows its configuration: the `iceServers` username is
   `<expiry>:<handle>`; note `<handle>`. Note the selected candidate pair's local
   and remote types (`host`, `srflx`, `relay`) and count the local candidates of
   type `relay` (one per TURN URL the browser allocated on).
3. On the TURN instance, read only:
   `sudo docker logs --since 5m lem-turn-coturn-1 2>&1 | grep -E 'allocation (new|delete)|error 486' | grep ':<handle>'`
   (with a relay allowance, `sudo grep ':<handle>' /var/log/lem-coturn/turn.log`
   gives the same lines). Count `allocation new` minus `allocation delete`: the
   allocations the one pane holds.
4. Open terminals 2, 3, 4, 6 and 8 (as today's tabs, all shown or not; each is
   one live connection), repeating 2-3 after each. Then close them one by one and
   check that each close gives its allocations back within a few seconds (H2).
5. Repeat 1-4 with the relay forced, the machine's connection setting on
   **Auto**: in Firefox, `about:config` `media.peerconnection.ice.relay_only`
   set to true; in Chrome, the client machine's own firewall blocking outbound
   UDP to everything but the TURN host (so `turns:` over TCP 443 is the only
   path; nothing is changed on any Lem server). Record whether the 4th pane on
   Chromium is refused with 486 and what its card says.
6. Record per browser: allocations per `auto` pane that went direct, per `auto`
   pane that relayed, per relay-only pane; the pane count at which a 486 first
   appears.

Decision: if a relay-only user cannot hold 4 panes (true on Chromium before
the fix of ADR-0015 §7.7), `user-quota` is the owner's call before step 6; with the `auto` count, §7.1's
"about 8 `auto` per user" is confirmed or corrected.

### M-9: battery on a phone

Procedure (one iPhone with Safari, one mid-range Android with Chrome, both
charged to 100 % and unplugged, screen brightness fixed, other apps closed,
the same Wi-Fi):

1. Baseline: open the hosted dashboard, sign in, leave **0** live panes (the
   workspace empty), switch to another browser tab so the dashboard tab is
   hidden, lock nothing (screen on, auto-lock off), 30 minutes. Read the battery
   percentage before and after (iOS: Settings, Battery, "Last 24 hours" per app;
   Android: Settings, Battery usage per app, and
   `adb shell dumpsys batterystats --charged` if a cable is allowed after).
2. Charge to 100 % again. Open **8** terminal panes (today's tabs) on an engine
   that prints nothing (idle shells), so all 8 are live; hide the dashboard tab
   the same way; 30 minutes; read the same numbers.
3. Repeat 2 with one of the 8 running `while :; do date; sleep 1; done`.
4. Record: drain per 30 minutes with 0, 8 idle and 8 with one chatty; whether the
   system froze the hidden tab (each pane reconnects when the tab is shown again:
   count the reconnects in the CP's log for the test account,
   `sudo docker logs --since 40m lem-cp-control-1 2>&1 | grep <test user id>`,
   read only); the phone's model and OS version.

Decision (§7.4): if 8 hidden panes drain noticeably more than 0 (more than a few
percentage points in 30 minutes, the owner's call), lower the narrow caps.

## Sources

Read for M-4, M-7 and M-12 (what no container can show), 2026-12-07:

- Chromium focus without activation: chromestatus feature 5179186249465856
  ("focus-without-user-activation": developer trial behind the flag
  `blocking-focus-without-user-activation`, shipping targeted later; default
  allowlist `*`); HTML's "allow focus steps"
  (https://html.spec.whatwg.org/multipage/interaction.html#allow-focus-steps):
  no activation required by default.
- WebKit: `Source/WebCore/dom/Element.cpp` (`Element::focus` refuses a
  cross-origin subframe's programmatic focus until the frame has had user
  interaction; https://bugs.webkit.org/show_bug.cgi?id=266507).
- Chromium dialogs: `dialog_util.cc`
  ("An embedded page at *origin* says"); removal of
  cross-origin dialogs, chromestatus 5148698084376576, "No longer pursuing".
- Firefox dialogs: the title names the frame's origin ("The page at *origin*
  says:"); https://bugzilla.mozilla.org/show_bug.cgi?id=1624978 (open).
- WebKit dialogs: blocked for cross-origin frames in r272607, then reverted
  (https://bugs.webkit.org/show_bug.cgi?id=221568).
- HTML, the sandboxed modals flag:
  https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#simple-dialogs
  (`alert` returns, `confirm` false, `prompt` null).
- Full screen: https://fullscreen.spec.whatwg.org/ (transient activation,
  consumed); Chromium `fullscreen_controller.cc`
  (the bubble names the requesting origin); Firefox
  `browser/base/content/browser-fullScreenAndPointerLock.js` (the warning
  names the top-level document's base domain); iPadOS names the top-level
  domain, iPhone has no element full screen.
- Keys: the table under M-7.

## Keeping the specs

The specs stay, behind `scripts/panes-measure.sh`, **outside the merge gate**:
they measure browsers and today's frames against fakes, their numbers depend on
the machine, and they take about 25 minutes for all three engines. WB-03
(`[secure]`, the focus gate) and WB-18 (the ring) take over M-4 as regression
tests once steps 5 and 3 exist; rerun the rest on a Playwright upgrade, before
step 6 (caps), and when a GPU renderer is proposed (M-8).

```bash
scripts/panes-measure.sh                                   # all, about 25 min
scripts/panes-measure.sh --project=chromium -g M-4
PANES_CPUS=8 PANES_MEMORY=16g scripts/panes-measure.sh -g "M-1 and"
PANES_HEADLESS=1 scripts/panes-measure.sh --project=webkit -g "M-1 and"   # no Xvfb; real X input is recorded as skipped
PANES_LABEL_SUFFIX=u.lem.test scripts/panes-measure.sh -g M-6   # labels same-site with D
```
