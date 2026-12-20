# Browser runtime harness

The resource-frame runtime (`internal/control/web/`) and the dashboard (`web/dashboard/`), as
built from this checkout, against **fakes**: a fake control plane (`fakecp/`, Node, no packages)
and a fake host (`fakehost/`, Go and pion, with a TURN server and a hostile test app), driven by
Playwright on Chromium, Firefox and WebKit. It covers the frame-isolation checks that need no real
engine.

```bash
scripts/runtime-e2e.sh                                   # every spec on Chromium, the subsets in tests/playwright.config.ts on Firefox and WebKit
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
JWS-shaped, unsigned) and signs in with one redirect; the fake host does not verify permits or
the browser's device proof. No one runs `lem approve` here: every browser context a spec uses is
given the pins the link would have stored (`tests/lib/pins.ts`, from the fake CP's
`/__rt/state`), for every test user and fake machine, before its first page loads. A spec that
tests the trust itself sets `pinned` to false and stores its own (`specs/trust.spec.ts`).

## Skips

Every skip says why in its own message. Three reasons recur:

- **Guests and a resource's own tab** hold no browser key, so the dashboard does not connect for
  them. The tests that need one connected are `fixme`; `specs/no-key.spec.ts` checks that both
  are refused in words and send nothing to the machine.

- **Firefox, a second connection in one app origin** (after a reload, a second tab, a second frame
  in one page) gathers no ICE candidates here, a limit of the fake host's pion setup in this
  container. Those tests are `fixme` on Firefox here, and run and pass on Firefox against the real
  engine in `e2e/`.
- **Chromium and WebKit only**: Firefox has no `isMobile` and is no phone's browser. No engine here
  draws the system's own edit menu or an on-screen keyboard: a spec stands in for them (a focused
  field, a `paste` event, the viewport shrinking), and only Chromium's touches are real (CDP);
  WebKit gets synthetic touch events, which exercise Lem's handling, not the engine's own touch
  dispatch, page zoom or long press.
