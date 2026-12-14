# Browser runtime harness

The resource-frame runtime (`internal/control/web/`) and the dashboard (`web/dashboard/`), as
built from this checkout, against **fakes**: a fake control plane (`fakecp/`, Node, no packages)
and a fake host (`fakehost/`, Go and pion, with a TURN server and a hostile test app), driven by
Playwright on Chromium, Firefox and WebKit. It covers the frame-isolation checks that need no real
engine. How to run it is in [`scripts/runtime-e2e.sh`](../../scripts/runtime-e2e.sh) and
[`scripts/rt-box.sh`](../../scripts/rt-box.sh); which specs each browser runs is in
[`tests/playwright.config.ts`](tests/playwright.config.ts).

The fakes are not the control plane or the engine. The fake CP signs nothing (permits are
JWS-shaped, unsigned) and signs in with one redirect; the fake host does not verify permits. The
fake CP is an executable reference for the headers and host rules.

## Skips

Every skip says why in its own message. Two reasons recur:

- **Firefox, a second connection in one app origin** (after a reload, a second tab, a second frame
  in one page) gathers no ICE candidates here, a limit of the fake host's pion setup in this
  container. Those tests are `fixme` on Firefox here, and run and pass on Firefox against the real
  engine in `e2e/`.
- **Chromium and WebKit only**: Firefox has no `isMobile` and is no phone's browser. No engine here
  draws the system's own edit menu or an on-screen keyboard: a spec stands in for them (a focused
  field, a `paste` event, the viewport shrinking), and only Chromium's touches are real (CDP);
  WebKit gets synthetic touch events, which exercise Lem's handling, not the engine's own touch
  dispatch, page zoom or long press.
