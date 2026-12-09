# ADR-0014 step 0: measurements

Results of the step-0 measurements of
[ADR-0014](0014-resources-in-their-own-tab.md) (§17, M-1 to M-10), run on
2026-12-07 in the runtime harness's Playwright 1.65 image on Chromium, Firefox
and WebKit. Nothing of the own-tab design is built; these measure browsers
against static pages laid out as §3 draws, with §3.3's shell headers and the
sandbox and `allow` attributes `D` gives its frames today.

*Amended 2026-12-09:* production's frames and own tabs moved from `lemhost.app` to
`lemhosted.app` on 2026-12-09; `lemhost.app` is retired and kept registered. The results do not
depend on the name, and mentions of production's frame domain below say `lemhosted.app`, except
where this record says what was deployed on 2026-12-07.

## Verdict

- **M-1 holds on all three engines in the harness; no stop rule fired.** Under
  a top-level `t<core>`, the app frame's `localStorage`, IndexedDB, Cache and
  worker registration survive a browser restart on Chromium, Firefox and
  WebKit, WebKit's `localStorage` included, and IndexedDB, Cache and the
  worker are separate from the Workspace's on every engine. Playwright's
  WebKit is not Safari: the stop rule for Safari is decided by the manual
  check below.
- **M-4 does not hold on Firefox and WebKit:** a frame without
  `allow-top-navigation` can traverse the tab's session history
  (`history.back()`, `history.go(-1)`) and so take the tab back to the page
  before it. Chromium blocks it. Its stop rule is "accept and record"; §7.2's
  bound ("at worst the tab reloads its front page") is wrong and needs
  correcting (below).
- **Two smaller contradictions:** on WebKit the Workspace frame read, in the
  same browser session, the `localStorage` value the tab had written (§8's
  "differ in every engine"); and on WebKit IndexedDB, Cache and the worker
  under the shell are not those of `a<core>` at top level (M-1's wording),
  which does not matter, since `a` hosts never load at top level.

## How it was measured

`scripts/own-tab-measure.sh` (not part of the merge gate) builds the runtime
harness's Playwright image as `lem-rt-measure:local-<checkout id>` and runs
`web/tests-runtime/tests/measure/` in one container on an internal network
with no route out. The test process serves the fixture
(`measure/fixture.ts`) over TLS on 127.0.0.1:443 under these names, with a
throwaway CA made in the container (`measure/entry.sh`):

| Name | Stands for | Serves |
|---|---|---|
| `t<core>.lemhost.test` | the shell `T` | any document path: §3.3's headers (CSP with `frame-src` the one `a` or `r` origin, COOP `same-origin`, CORP, `Origin-Agent-Cluster: ?1`, `no-referrer`, `no-store`); its script does `history.replaceState(null, '', '/')` first, then mounts the frame with `D`'s sandbox and `allow` |
| `a<core>.lemhost.test` | the app `A` | `/__bb/start` (the connection frame's headers, `frame-ancestors` `D` and `T`), `/app/...` (content, as the worker frames it), the worker at `/__bitbang__/label-sw.js` with scope `/`; `/top`, a top-level page for comparison only |
| `r<core>.lemhost.test` | the terminal `R` | `/__bb/term` with the terminal's CSP |
| `app.lem.test` | the Workspace `D` | `D`'s headers, one frame of `A` or `R` |
| `t`/`a<other core>` | a hostile resource | the same, for M-10 |
| `evil.test` | another site | links to `T` |

`lemhost.test` and `lem.test` are different sites, as `lemhosted.app` and
`lem.gg` are. "Restart" is a persistent profile closed and launched again on
the same directory. Each test writes what it saw to
`measure-out/playwright/measure/<engine>.jsonl`; `expect.soft` marks where an
ADR assumption does not hold, so the run ends red on the findings above (Firefox
M-4, WebKit M-1's `localStorage` separation, WebKit M-4).

**What the harness changes, and what it cannot show:**

- **Chromium runs with third-party storage partitioning on.** Playwright
  launches Chromium with `ThirdPartyStoragePartitioning` disabled (its
  `chromiumSwitches.ts`), which Chrome ships enabled since 115; without it a
  cross-site frame's storage is not partitioned at all (measured: the
  Workspace frame read the tab's canaries). The measure config re-enables it.
  The e2e harness re-enables it too since build step 6; the runtime harness
  does not, so its Chromium lanes run frames with unpartitioned third-party
  storage, unlike Chrome (see "Elsewhere").
- **Playwright's WebKit is not Safari.** It is WebKitGTK with libsoup's cookie
  store and no Intelligent Tracking Prevention: no 7-day cap on
  script-writable storage, no ITP classification, and cookie rules that are
  not CFNetwork's. Safari's own results come from the manual check.
- **Playwright's WebKit stops ("Assertion error")** on a click whose
  navigation swaps into the shell's browsing context group, and on a
  `location.replace` from `D`'s group into the shell's. The specs click links
  from page script there (so WebKit sends no `Sec-Fetch-User`), keep one shell
  tab open in each context, and do not measure §4.2's bounce on WebKit.
- **Firefox runs with certificate errors overridden** (Playwright's Firefox
  cannot trust the run's CA) and `dom.serviceWorkers.testing.enabled`. After a
  restart its worker controls the frame but answers no fetch, under the shell
  and in the Workspace alike: a limit of this harness, not of the layout.
  Firefox's cookie behaviour is set to 5 (Total Cookie Protection), its
  shipped Standard mode.
- **Session restore** (M-8): neither Chromium (`--restore-last-session`) nor
  Firefox (`browser.startup.page` 3) restored tabs under Playwright, and
  WebKit has no restore here. Not measured.
- **Processes** (M-9): only Chromium shows them (an out-of-process frame is a
  target of its own).

## Results

"Harness" columns are Playwright 1.65's Chromium, Firefox and WebKit.

| # | Method | Chromium | Firefox | WebKit (Playwright) | Stop rule | Real device |
|---|---|---|---|---|---|---|
| M-1 | Canaries (`localStorage`, IndexedDB, Cache, worker) written in `A` framed by `T`; read in `A` framed by `D` and at `A`'s top level; the profile restarted; read again in both layouts | Under `T`: all four survive the restart; separate from `D`'s (`D`'s frame saw none of them, its own writes did not reach `T`); same as `A` at top level | Same as Chromium | Under `T`: all four survive the restart, `localStorage` included. IndexedDB, Cache, worker separate from `D`'s. `localStorage`: `D`'s frame read `T`'s value in the same session, its own write did not reach `T`, and after the restart it read nothing. IndexedDB, Cache and the worker under `T` are not those of `A` at top level (keyed by the top origin); `localStorage` is | Not fired | Safari macOS and iOS: manual check, step 1 |
| M-1, cookies | Native cookies set by `A`'s script (host-only `SameSite=None`/`Lax`/default, `Domain=`, `Partitioned`) in both layouts, restart | Under `T` all are set and survive. `SameSite=None` cookies (host and `Domain=`) are one jar with `D`'s frame (third-party cookies allowed); `Partitioned` separate | All separate per layout, all survive | Only the `Domain=lemhost.test` cookie is set from the frame under `T`; host-only cookies are refused; `D`'s frame sets none of its own | Informational: Lem's shim keeps an app's cookies in the worker's jar (CacheStorage), which M-1 covers | Safari: step 1 (cookie line) |
| M-2 | Worker registers and controls under `T`; canary not visible to `D`'s frame; in each mode the engine has here | Incognito context and third-party cookies blocked: controls, separate | Strict tracking protection and private browsing (`browser.privatebrowsing.autostart`): controls, separate | Ephemeral context: controls; `D`'s frame read `T`'s `localStorage` in the session (as M-1) | Not fired | Safari private window, iOS, Brave: by hand (step 1 in a private window) |
| M-3 | From `A` and `R` framed by `T`: `window.open('')` and `window.open(evil)`, then the popup sets `opener.top.location`. Control: the shell without COOP | `window.open` returns `null`, popup has no opener, tab untouched. Control: opener present, the popup's navigation refused (SecurityError) | No opener, tab untouched. Control: opener present, **the popup navigates the tab** | No opener, tab untouched. Control: opener present, navigation refused | Holds: COOP is what stops it (Firefox) | Safari: step 3 |
| M-4 | Tab history: `evil.test`, then a link to `T`. From the frame: `top.location=`, `window.open(u, '_top')`, `history.back()`, `history.go(-1)`, and two `back()` after the frame's own navigation | All refused; the tab stays at `/` | `top.location` and `_top` refused; **`history.back()` and `go(-1)` take the tab back to `evil.test`** (after the frame's own entry, the second `back()` does) | As Firefox | Fired: accept and record (§7.2, §15 to correct) | Safari: step 4 |
| M-5 | Non-extractable ECDSA P-256 key made in `T`, kept in `lem-tab`; export tried; restart; sign and verify with the stored public key | Survives; `exportKey('pkcs8')` refused; `extractable` false after restart; signature 64 bytes (P1363) | Same | Same | Not fired | Safari: step 2; the 7-day cap needs a week of Safari use (step 6) |
| M-5, private | Key made and stored in each M-2 mode | Works | Works (private browsing too) | Works (ephemeral) | — | Safari private window: step 2 |
| M-6 | — | — | — | — | — | iOS by hand once the shell exists (step 4 of the build); the Home Screen part now: step 5 |
| M-7 | Link from `evil.test` to `T/x/y?q=1#/admin`, and a typed `T/p/q?r=1#frag`: `location`, what the shell found, every later request's path and `Referer`; §4.2's bounce (new tab with `noopener`, `location.replace` to `D`, `location.replace` back) | Address `/` at once; the path, query and fragment found in memory; no later request carries any of them (the document's own request carries path and query; no `Referer` anywhere after); the bounce leaves one history entry | Same | Same; bounce not measured (Playwright) | Not fired | Safari: step 4 |
| M-8 | Back to `evil.test`, forward, reload | Forward and reload load `/` (request `/`) | Same | Same | Not fired | Session restore on every browser: step 4 |
| M-9 | `window.originAgentCluster` in `T`, `A` under `T`, `A` under `D`; Chromium: out-of-process frame targets. Control: no `Origin-Agent-Cluster` on shell or frame | `true` everywhere. With the header, `A`'s frame under `T` is out of process; without it, in `T`'s process | `true` everywhere; processes not observable here | `true` everywhere; processes not observable here | Informational: on Chromium desktop the header separates the shell from same-site frames; §7.2's residual stands for Firefox and WebKit | — |
| M-10 | Hostile app on another label, in its own tab, sets `Domain=lemhost.test` cookies named `__Host-lem_tab`, `__HOST-…`, `__host-…`, nameless `=__Host-…`, `__Secure-…`, plain; what `T` receives and what the victim app sees | `__Host-` with `Domain=`, both case variants and the nameless one refused; `__Secure-lem_tab` and `lem_tab` reach `T` and every label, and the victim app under `D` | Same, but the victim app under `D` sees none (partitioned) | Same as Chromium | Informational (no Lem credential is a cookie on label hosts) | — |
| Fetch Metadata | `Sec-Fetch-*` on each way into a `t` host | Shell document: `document`/`navigate` always; `Site` `none` typed and reloaded, `cross-site` from a link, from `D`'s `window.open(…, 'noopener')` and its `location.replace`; shell's own `POST`: `same-origin`, `cors`, `Origin` `T`; app script's `POST` to `T`: `same-site`, `no-cors`, `Origin` `A`; `evil.test` framing `T`: `iframe`, `cross-site` | Same; a reload of a tab reached by a cross-site link sends `Site: cross-site` (Chromium `same-origin`) | Same values; no `Sec-Fetch-User` (no input click, above); `location.replace` not measured | §3.2's `Dest`/`Mode` rule and §5.2's `same-origin` plus exact `Origin` separate the shell from frames on every engine | — |
| Web Locks (§4.1) | Two shell tabs: one holds `lem-tab-exchange` shared; the other asks exclusive and shared with `ifAvailable`, then exclusive | Available; exclusive refused while shared is held, shared granted, exclusive granted on release (3.7 s); `A`'s frame sees none of `T`'s locks | Same | Same | — | Safari: step 2 |

## What the measurements contradict in ADR-0014

1. **§7.2 "Traverse the tab's history" and §15's residual.** On Firefox and
   WebKit a frame can call `history.back()`/`go(-1)` and move the tab to the
   entry before the shell: the page the user came from, on another site, or
   (forward) the one after. It cannot choose the URL, but when the previous
   entry is a page of the attacker's (the link that opened the tab), the tab
   goes back to it. The bound is "the tab leaves for its previous or next
   entry", not "at worst the tab reloads its front page". A tab opened from the
   Workspace has no other entry (the bounce uses `location.replace`: one entry,
   measured on Chromium and Firefox), so there it has nowhere to go. The same
   holds for `D` today. M-4's stop rule says to accept and record this.
2. **§8 "Storage, Cache and IndexedDB … differ in every engine".** True for
   IndexedDB, Cache and the worker on every engine, and for `localStorage` on
   Chromium and Firefox. On WebKit (Playwright) the Workspace's frame read the
   `localStorage` value the tab wrote earlier in the same browser session; its
   own writes stayed its own and were gone after the restart. Same app origin,
   same user, so no one else's data; but the "two browsers" picture is not
   exact on WebKit. Real Safari to confirm (step 1).
3. **M-1's wording "the same storage as `a<core>` at top level".** On WebKit
   IndexedDB, Cache and the worker registration under `T` are keyed by `T`, not
   shared with `A` at top level. Immaterial (`a` hosts refuse top level), but
   the measurement's text should say "first-party, persistent and not the
   Workspace's" rather than "the same as top level".
4. **§8, native cookies.** Chromium shares `SameSite=None` cookies between the
   tab and the Workspace (as §8 says); Firefox separates all of them. Playwright's
   WebKit accepts only a `Domain=` cookie from the frame. Lem's apps keep cookies
   in the worker's jar, so this matters only to app script that reaches the
   browser's own `document.cookie` setter.
5. **§7.2 "Spectre-class reads".** On Chromium the shell's
   `Origin-Agent-Cluster: ?1` (with the frame's) puts the same-site frame in a
   process of its own (measured, with a control). The residual stands as
   written for Firefox and WebKit.

Nothing measured contradicts M-3, M-5, M-7, M-8, M-10, §3.2's `Sec-Fetch`
rules or §4.1's use of Web Locks.

## Real Safari and iOS: one manual check

No deployed Lem endpoint can show M-1: nothing on `lemhost.app` runs script at
top level (`t` hosts get the refusal page today, `internal/cp/server/server.go`
`labelHost`; `a` and `r` hosts refuse top-level documents). The check uses the
public web-platform-tests server instead, which has the same shape: `www.wpt.live`
and `www1.wpt.live` are two hosts of one site that is not on the public suffix
list (as `t` and `a` on `lemhosted.app`), `not-wpt.live` is another site (as
`app.lem.gg`), its pages carry no CSP or `X-Frame-Options`, and its `pipe=`
query sets response headers. Nothing Lem's is involved and nothing is sent but
page loads.

**Needs:** a Mac with Safari (Settings → Advanced → "Show features for web
developers"), and for iOS the iPhone or iPad on a cable with Settings → Apps →
Safari → Advanced → Web Inspector on (then Safari on the Mac → Develop → the
device → the page). About 10 minutes. Use normal (not private) windows unless a
step says so.

**The three pages** (open each in its own tab):

- **Shell:** `https://www.wpt.live/common/blank.html?pipe=header(Cross-Origin-Opener-Policy,same-origin)|header(Origin-Agent-Cluster,%3F1)`
- **Workspace:** `https://not-wpt.live/common/blank.html`
- **App at top level:** `https://www1.wpt.live/common/blank.html`

**Frame it** (in the Shell and Workspace tabs: Web Inspector → Console, top
context):

```js
const f = document.createElement('iframe'); f.src = 'https://www1.wpt.live/common/blank.html';
f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals');
f.width = 600; f.height = 300; document.body.append(f);
```

Then pick the `www1.wpt.live` frame in the console's execution-context menu
(beside the prompt) to run WRITE and READ in the frame.

```js
// WRITE (replace 'tab' by 'ws' in the Workspace tab)
(async (t) => { localStorage.setItem('m1', t);
  await new Promise((res, rej) => { const r = indexedDB.open('m1', 1); r.onupgradeneeded = () => r.result.createObjectStore('s');
    r.onsuccess = () => { const tx = r.result.transaction('s', 'readwrite'); tx.objectStore('s').put(t, 'k'); tx.oncomplete = () => { r.result.close(); res(); }; }; r.onerror = () => rej(r.error); });
  await (await caches.open('m1')).put('/m1', new Response(t));
  document.cookie = `m1=${t}; Path=/; Secure; SameSite=None; Max-Age=2592000`; return 'wrote ' + t; })('tab')
```

```js
// READ
(async () => { const idb = await new Promise((res) => { const r = indexedDB.open('m1', 1); r.onupgradeneeded = () => r.result.createObjectStore('s');
    r.onsuccess = () => { const g = r.result.transaction('s').objectStore('s').get('k'); g.onsuccess = () => { r.result.close(); res(g.result ?? null); }; }; r.onerror = () => res('error'); });
  const c = (await caches.has('m1')) ? await (await caches.open('m1')).match('/m1') : null;
  return JSON.stringify({ local: localStorage.getItem('m1'), idb, cache: c ? await c.text() : null, cookie: (document.cookie.match(/(?:^|; )m1=([^;]*)/) || [])[1] ?? null }); })()
```

1. **M-1.** Shell tab: frame it, WRITE `'tab'`, READ (all `tab`; note the
   cookie). Workspace tab: frame it, READ (expected: no `tab` in `local`,
   `idb`, `cache`), WRITE `'ws'`. Shell tab: READ again (still `tab`). App tab:
   READ (informational). Quit Safari (Mac: ⌘Q; iOS: swipe Safari away in the
   app switcher), open it, open the three pages again, frame them, READ in each.
   **M-1 holds on that Safari** if the Shell frame still reads `tab` for
   `local`, `idb` and `cache` after the restart, and the Workspace frame never
   read `tab` for `idb` and `cache`. **The stop rule fires** if the Shell
   frame's `local` (or `idb`, `cache`) is gone after the restart. Note whether
   the Workspace frame read `tab` in `local` before the restart (contradiction
   2) and what `cookie` reads in each.
2. **M-5 and Web Locks.** Shell tab, top context:
   ```js
   (async () => { const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
     const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
     await new Promise((res) => { const r = indexedDB.open('lem-tab', 1); r.onupgradeneeded = () => r.result.createObjectStore('keys');
       r.onsuccess = () => { const tx = r.result.transaction('keys', 'readwrite'); tx.objectStore('keys').put({ key: kp.privateKey, jwk }, 'current'); tx.oncomplete = () => res(); }; });
     return 'key stored, locks: ' + typeof navigator.locks?.request; })()
   ```
   After the restart of step 1, in the Shell tab's top context:
   ```js
   (async () => { const rec = await new Promise((res) => { const r = indexedDB.open('lem-tab', 1); r.onupgradeneeded = () => r.result.createObjectStore('keys');
       r.onsuccess = () => { const g = r.result.transaction('keys').objectStore('keys').get('current'); g.onsuccess = () => res(g.result); }; });
     if (!rec) return 'no key';
     const d = new TextEncoder().encode('x'); const s = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rec.key, d);
     const p = await crypto.subtle.importKey('jwk', rec.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
     return JSON.stringify({ extractable: rec.key.extractable, verified: await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, p, s, d), bytes: s.byteLength }); })()
   ```
   Holds if `{"extractable":false,"verified":true,"bytes":64}`. Repeat the
   first snippet in a private window and close it: note whether it works there.
3. **M-3.** In the Shell tab's frame context: `window.open('')` should return
   `null`; `window.open('https://not-wpt.live/common/blank.html')` opens a tab
   whose console (top context) should say `window.opener === null` is `true`.
   Control: the same in a tab at `https://www.wpt.live/common/blank.html`
   (no COOP) with the frame added: both return a window there.
4. **M-4, M-7, M-8.** In one tab: load `https://not-wpt.live/common/blank.html`,
   then type the Shell address with `&x=1#frag` appended. In its top context run
   `history.replaceState(null, '', location.pathname + '?pipe=header(Cross-Origin-Opener-Policy,same-origin)')`
   (the fragment and `x=1` gone from the address bar), frame it, and in the
   frame's context run `history.back()`. **M-4:** does the tab go back to
   `not-wpt.live`? (Firefox and WebKit in the harness: yes; Chromium: no.)
   Then press Forward: **M-7/M-8:** the address has no `x=1` and no `#frag`.
   Reload: the same. Quit Safari with that tab open, reopen with History →
   Reopen All Windows from Last Session: the same address (session restore).
5. **M-6, Home Screen only (iOS).** On the Shell tab: Share → Add to Home
   Screen, with "Open as Web App" on. Open it from the Home Screen, frame it,
   READ in the frame: `null` everywhere means the web app has storage of its
   own (expected). Then in its top context
   `location.href = 'https://not-wpt.live/common/blank.html'`: note whether it
   stays inside the web app or opens Safari. That tells whether §4.2's bounce
   through `app.lem.gg` could complete inside a Home Screen app (it would need
   its own Lem sign-in there). The key bar and viewport parts of M-6 need the
   built shell.
6. **The 7-day cap (M-5, M-1), slow.** Leave the step-1 data; use Safari as
   usual for eight days without opening any `wpt.live` page; then READ in a
   framed Shell tab and run the second M-5 snippet. Data gone means ITP's cap
   applies to a site used only through such tabs; a real tab user interacts
   with the shell's site first-party at each use, which this step does not
   model. Optional.

**If the owner wants the check on `lemhosted.app` itself** (not built, not
deployed; for the lead to decide): two fixed names outside the label grammar,
say `measure-t.lemhosted.app` and `measure-a.lemhosted.app`, served by nginx from a
static directory in a `server_name` block ahead of the `*.lemhosted.app` one,
unauthenticated, no cookie, no API, no CP involvement: the shell page with
§3.3's headers and a script that frames the other host and offers buttons for
WRITE, READ and the key snippets, and the framed page with the same buttons.
What it exposes: the first top-level documents on `lemhosted.app` that run
script, same-site with every user's labels, reachable by anyone. Its script is
ours and fixed, so it reads nothing of anyone's, but while it is up the
invariant "every top-level document on `lemhosted.app` is the refusal page" does
not hold, and a compromise of that directory would be a same-site writer
against every label (cookie tossing, M-10). The wpt.live check above answers
the same questions without it.

## Elsewhere

- **The runtime harness's Chromium is unpartitioned.** When these were
  measured, `e2e/` and `web/tests-runtime/` both launched Chromium with
  Playwright's defaults, third-party storage partitioning off, so ADR-0013's
  B-6 on Chromium was measured without partitioning. Build step 6 enabled it
  in `e2e/`, whose Chromium projects now partition as Chrome does.
  `web/tests-runtime/` still runs Playwright's default; worth enabling there
  (`measure/playwright.config.ts` shows how).

## Keeping the specs

The specs stay, behind `scripts/own-tab-measure.sh`, **outside the merge
gate**: they measure browsers against fixture pages, not Lem code; three of
their expectations fail by design (the findings above), so a gate would need a
ratchet for them; they need two Playwright-WebKit workarounds; and they take
about five minutes. Rerun them on a Playwright upgrade or before step 6 of the
build, when OT-18 (`frame-site.spec.ts`, own-tab profile) and OT-08 take over
as the regression tests against the real shell.

```bash
scripts/own-tab-measure.sh                        # all, about 5 min
scripts/own-tab-measure.sh --project=webkit -g M-1
```
