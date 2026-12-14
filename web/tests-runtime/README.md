# Browser runtime harness

The resource-frame runtime (`internal/control/web/`) and the dashboard (`web/dashboard/`), as
built from this checkout, against **fakes**: a fake control plane (`fakecp/`, Node, no packages)
and a fake host (`fakehost/`, Go and pion, with a TURN server and a hostile test app), driven by
Playwright on Chromium, Firefox and WebKit. It covers the frame-isolation checks that need no real engine.

```bash
scripts/runtime-e2e.sh                                   # every spec on Chromium; Firefox and WebKit the subset in tests/playwright.config.ts
RT_ALL_ENGINES=1 scripts/runtime-e2e.sh                  # every spec on every engine
scripts/runtime-e2e.sh --project=chromium -g 'an app URL opened top-level'
RT_SCREENS=1 scripts/runtime-e2e.sh --project=chromium screens   # screenshots of every page and dialog: out/playwright/screens/
RT_TERM_RENDERER=dom scripts/runtime-e2e.sh --project=chromium     # WebGL taken away: xterm's DOM renderer throughout
RT_TERM_RENDERER=webgl scripts/runtime-e2e.sh --project=chromium   # the software GL passed off as a GPU: WebGL throughout
RT_SHARD=2/4 RT_PROJECT=chromium scripts/runtime-e2e.sh  # Playwright's shard 2 of 4 (CI's matrix)
RT_SPLIT=8 scripts/runtime-e2e.sh --fully-parallel       # eight runners here, each against a topology of its own
RT_CPUS=1 RT_ALL_ENGINES=1 RT_PROJECT=webkit scripts/runtime-e2e.sh -g flick --repeat-each=10   # the browsers on one CPU: a loaded CI runner
scripts/rt-box.sh own-tab-shell keybar                   # the inner loop: in sealed boxes at once
```

The fakes are not the control plane or the engine. The fake CP signs nothing (permits are
JWS-shaped, unsigned) and signs in with one redirect; the fake host does not verify permits. The
fake CP is an executable reference for the headers and host rules.

## Skips

Each skip under `RT_ALL_ENGINES=1 scripts/runtime-e2e.sh`, and why it is not a failure:

| Engine | Spec | Why |
|---|---|---|
| Firefox | `hostile-app` › only Lem's worker, at /, whatever the app registers or caches | `fixme`: in this harness a second connection in one app origin (after a reload, or a second tab) gathers no ICE candidates on Firefox, a limit of the fake host's pion setup in this container. The row runs on Firefox against the real engine in `e2e/` (`hostile.spec.ts`, passes) |
| Firefox | `hostile-app` › reload: D reloaded, the app reopens through its registered worker | the same `fixme`; runs and passes on Firefox in `e2e/` |
| Firefox | `signout` › sign out in one tab tears the other down first, then A1 holds nothing | the same `fixme` (the second tab is a second connection); runs on Firefox in `e2e/` (`signout.spec.ts`) |
| Firefox | `workspace-kept` › a reload brings the workspace back…; a pane's + opens a second tab onto the app… | the same `fixme` (each makes a second connection in one app origin: after a reload, or a second frame in one page) |
| Firefox | `terminal` › pasted text loses its escapes, inside the bracket the shell asked for | Firefox ignores `clipboardData` on a synthetic `paste` event, so the test cannot paste; the escape filtering is the same code on every engine and runs on Chromium and WebKit |
| Firefox, WebKit | `terminal` › keyboard paste and copy (8 tests) | they read and write the real clipboard, and Playwright grants clipboard permissions only on Chromium; the key handling is the same code on every engine, the copy keys run on every engine in `copy keys` (what the copy writes, recorded in the frame), and the escape filtering runs on WebKit in the synthetic-paste test above |
| WebKit | `signout` › a clear that could not delete everything reports failure, and stays pending | WebKit keeps a top-level page and a framed page of one origin in separate IndexedDB partitions (measured), so the test cannot hold the frame's database open from outside; `clear_failed` is exercised on Chromium and Firefox |
| Firefox, WebKit | `fullscreen` › browser fullscreen with Escape locked to the page | Keyboard Lock is Chromium's alone; the page layer, the app pane and the frame-message checks run on every engine |
| Firefox, WebKit | `mobile` › screens: the terminal on a phone | screenshots only (`RT_SCREENS=1`), taken on Chromium. The other `mobile` specs run on every engine, but only Chromium's touches are real (CDP `Input.dispatchTouchEvent`); Firefox and WebKit get synthetic touch events in the frame (WebKit's a plain `Event` carrying the touch lists: Playwright's WebKit has no `Touch` constructor), which exercise term.js and xterm's wheel handling on that engine, not its own touch dispatch, page zoom or long press |
| Firefox | `touch-paste` (touch paste as an iPhone and an iPad) | Firefox has no `isMobile` and is no iOS or Android browser; the spec runs on Chromium and, by default, on WebKit. No engine here draws the system's own edit menu (iOS's callout, Android's toolbar) or an on-screen keyboard, and none focuses a field on a held touch as iOS's and Android's own long press does: the spec focuses the field under the finger where they would, a `paste` event at a field stands for the system's Paste, and the field's `inputmode` for the keyboard |
| Firefox | `keybar` (the key bar over the on-screen keyboard: its touch tests) | as `touch-paste`: no `isMobile`, no phone's browser; the spec runs on Chromium and, by default, on WebKit, and its desktop test (no bar with a fine pointer) on every engine. No engine here raises an on-screen keyboard: the page's viewport shrinking while the terminal has the focus stands for one (Android's Chrome shrinks it so; on iOS the dashboard's `lib/viewport.ts` does the same for the frame), and a stand-in `visualViewport` in the frame for iOS's. A held key is a CDP touch on Chromium and the mouse on WebKit (pointer events either way) |
