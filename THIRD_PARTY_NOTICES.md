# Third-party notices

Lem is licensed under the GNU Affero General Public License v3.0 or later
(see `LICENSE`). Parts of this repository are derived from third-party
software under other licences. This file records where each part came from,
at which commit, and under which licence.

## 1. BitBang

Lem is a fork of BitBang, taken from
[richlegrand/bitbang-cli](https://github.com/richlegrand/bitbang-cli) at commit
`4d1610a5d68041298fe20431e04834974aaa0b84` and
[richlegrand/bitbang-server](https://github.com/richlegrand/bitbang-server) at
commit `dbad2a72e5f661e756140c8d33cc77516e17b0e5`, both under the MIT
licence below (kept verbatim as `third_party/bitbang/LICENSE.bitbang-cli` and
`third_party/bitbang/LICENSE.bitbang-server`). Files derived from BitBang
(listed in `scripts/check-license-headers.sh`) carry this notice and stay
under this licence.

```text
MIT License

Copyright (c) 2026 Rich LeGrand

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 2. Go module dependencies

Linked into the binaries built from the root `go.mod`. Generated with
`go-licenses csv ./...` (v1.6.0, linux/amd64) inside Docker at commit
`bc7a306`; the module's own packages (the BitBang-derived code above) are
omitted. Every entry is MIT, BSD-2-Clause, BSD-3-Clause or Apache-2.0; none
is copyleft or restricts commercial use. Apache-2.0 is compatible with the
AGPL v3; its NOTICE requirement is met in §2.1.

| Module | Version | Licence |
|---|---|---|
| filippo.io/edwards25519 | v1.2.0 | BSD-3-Clause (added for `internal/protocol`: Ed25519 point decoding for the small-order and canonical-encoding checks on public keys) |
| github.com/coreos/go-oidc/v3 | v3.21.0 | Apache-2.0 (added for `internal/cp/auth`: OIDC discovery, provider keys, id_token signature and standard claim checks; NOTICE in §2.1) |
| github.com/dustin/go-humanize | v1.0.1 | MIT |
| github.com/go-jose/go-jose/v4 | v4.1.4 | Apache-2.0; its `json` package is a fork of Go's `encoding/json`, BSD-3-Clause (required by go-oidc; no NOTICE file) |
| github.com/google/uuid | v1.6.0 | BSD-3-Clause |
| github.com/gorilla/websocket | v1.5.4-0.20240701034025-d67f41855da4 | BSD-2-Clause |
| github.com/pion/datachannel | v1.6.0 | MIT |
| github.com/pion/dtls/v3 | v3.1.4 | MIT |
| github.com/pion/ice/v4 | v4.4.9 | MIT |
| github.com/pion/interceptor | v0.1.44 | MIT |
| github.com/pion/logging | v0.2.4 | MIT |
| github.com/pion/mdns/v2 | v2.2.2 | MIT |
| github.com/pion/randutil | v0.1.0 | MIT |
| github.com/pion/rtcp | v1.2.16 | MIT |
| github.com/pion/rtp | v1.10.1 | MIT |
| github.com/pion/sctp | v1.9.5 | MIT |
| github.com/pion/sdp/v3 | v3.0.18 | MIT |
| github.com/pion/srtp/v3 | v3.0.10 | MIT |
| github.com/pion/stun/v3 | v3.1.5 | MIT |
| github.com/pion/transport/v4 | v4.0.2 | MIT |
| github.com/pion/turn/v5 | v5.0.3 | MIT |
| github.com/pion/webrtc/v4 | v4.2.12 | MIT |
| github.com/remyoudompheng/bigfft | v0.0.0-20230129092748-24d4a6f8daec | BSD-3-Clause |
| github.com/skip2/go-qrcode | v0.0.0-20200617195104-da1b6568686e | MIT |
| github.com/tetratelabs/wazero | v1.12.0 | Apache-2.0 (`internal/engine/resources/screen`: runs the libghostty-vt wasm module of §6 in pure Go; in a `lem` binary once a command links that package; NOTICE in §2.1) |
| github.com/wlynxg/anet | v0.0.5 | BSD-3-Clause |
| golang.org/x/crypto | v0.54.0 | BSD-3-Clause |
| golang.org/x/net | v0.57.0 | BSD-3-Clause (also `publicsuffix`, used by `internal/cp/config`) |
| golang.org/x/oauth2 | v0.36.0 | BSD-3-Clause (added for `internal/cp/auth`: the authorization request, PKCE and the code exchange) |
| golang.org/x/sys (unix) | v0.47.0 | BSD-3-Clause |
| golang.org/x/term | v0.45.0 | BSD-3-Clause |
| golang.org/x/time (rate) | v0.14.0 | BSD-3-Clause |
| modernc.org/libc | v1.72.3 | MIT (contains code derived from musl, MIT) |
| modernc.org/mathutil | v1.7.1 | BSD-3-Clause (go-licenses reported Unknown; read from its LICENSE) |
| modernc.org/memory | v1.11.0 | BSD-3-Clause |
| modernc.org/sqlite | v1.52.0 | BSD-3-Clause (also the control core's database, `internal/cp/store`) |

The control core (`internal/cp`) added `coreos/go-oidc/v3`, `go-jose/v4` and
`golang.org/x/oauth2`, read from each module's LICENSE (and NOTICE) at the
versions above rather than regenerated with `go-licenses`.

### 2.1 Apache-2.0 NOTICE files

`github.com/coreos/go-oidc/v3` v3.21.0 ships this NOTICE, reproduced as
Apache-2.0 §4(d) requires:

```text
CoreOS Project
Copyright 2014 CoreOS, Inc

This product includes software developed at CoreOS, Inc.
(http://www.coreos.com/).
```

`github.com/go-jose/go-jose/v4` v4.1.4 ships no NOTICE file.

`github.com/tetratelabs/wazero` v1.12.0 (read from the module's LICENSE and
NOTICE at that version; `go.sum` holds its checksum, which the Go checksum
database confirmed when it was added) ships this NOTICE:

```text
wazero
Copyright 2020-2023 wazero authors
```

The server code links the CLI's versions of `gorilla/websocket` and
`golang.org/x/sys` (one module, higher version wins). Modules that are
required but not linked on linux/amd64 (for example `mattn/go-isatty`,
`ncruces/go-strftime`, test-only modules) are not listed; regenerate the
list for each release target when binaries are published.

## 3. Vendored browser libraries (redistributed)

*`internal/agent/shellweb`, and with it the copy described in this section,
was removed. The record of what was vendored, and how it was checked, is
kept below; the browser runtime's own copy of the same files is listed
separately.*

The terminal page (`internal/agent/shellweb/static/index.html`) loads
xterm.js from the engine itself, not from a CDN. The
files are copied byte for byte from the npm packages, at the versions the
upstream page referenced on jsDelivr, into
`internal/agent/shellweb/static/vendor/<package>-<version>/` at their
package paths, and embedded in the engine binary. No runtime page loads
anything from a third-party origin; eruda (a debugging panel upstream
loaded from jsDelivr under the `!debug` URL flag) was removed, not
vendored.

Each tarball was fetched inside a `node:24-bookworm-slim` container on
2026-11-28 and checked against the registry's published `dist.integrity`
(SHA-512) and `dist.shasum` (SHA-1); both matched. The licence is the
package's own `LICENSE` file (and its `package.json` says `MIT`).
`third_party/vendored.sha256` lists the same file hashes, and the
licence-header gate holds the files to them.

| Package | Version | Source | Tarball SHA-256 | Licence |
|---|---|---|---|---|
| @xterm/xterm | 5.5.0 | `https://registry.npmjs.org/@xterm/xterm/-/xterm-5.5.0.tgz` (integrity `sha512-hqJHYaQb5OptNunnyAnkHyM8aCjZ1MEIDTQu1iIbbTD/xops91NB5yq1ZK/dC2JDbVWtF23zUtl9JE2NqwT87A==`) | `bd954fa721872170188cc5d7e83e88db3c83c9a18a4e8d24c2783d26491f59d2` | MIT |
| @xterm/addon-fit | 0.10.0 | `https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.10.0.tgz` (integrity `sha512-UFYkDm4HUahf2lnEyHvio51TNGiLK66mqP2JoATy7hRZeXaGMRDr00JiSF7m63vR5WKATF605yEggJKsw0JpMQ==`) | `917ac44972453d5eed52edc1e50260c76398ce48cf2290c2e60671102bba0b33` | MIT |

| Vendored file (under `internal/agent/shellweb/static/vendor/`) | Package path | SHA-256 |
|---|---|---|
| `xterm-5.5.0/lib/xterm.js` | `lib/xterm.js` | `1f991ac3b4b283ebf96e60ae23a00a52765dd3a2e46fa6fdda9f1aab032f7495` |
| `xterm-5.5.0/css/xterm.css` | `css/xterm.css` | `ba8e6985669488981ccf40c0cefe3aba80722cb6c92de7ad628b0bd717faf2b6` |
| `xterm-5.5.0/LICENSE` | `LICENSE` | `b569f629d00f2626a8100df2a1798210535621e42164dfd426a6fe5aac7b0ccd` |
| `addon-fit-0.10.0/lib/addon-fit.js` | `lib/addon-fit.js` | `bdaefa370b1bfc42ee88d46fe6072400902a4d4b2d45cd93438dda9b23c97089` |
| `addon-fit-0.10.0/LICENSE` | `LICENSE` | `e256f01188af527e4d06d21d06fbf785ae9c50d4b328bf03cbe0ba7f0aa4228f` |

### The terminal page's copy (`internal/control/web/vendor/`)

The resource-origin terminal page (`internal/control/web/term.html`),
which the control plane serves on each terminal origin,
loads its own copy from `internal/control/web/vendor/<package>-<version>/`.
It had the same five 5.5.0 and 0.10.0 files, byte for byte, until terminal
stage 1a moved it to xterm.js 6 and added the WebGL renderer: the latest
stable releases (not betas) of the three packages, the addons the ones
published for xterm 6.0.0 (`peerDependencies`: none; `dependencies`: none).
Terminal stage 1b added three more addons published with xterm 6.0.0, the
same way: search (the find bar), web links (plain URLs as links) and unicode
graphemes (character widths; the registry's latest, 0.4.0, which its README
calls experimental). The page loads the packages' UMD builds (`lib/*.js`) as classic scripts,
as before; the `.mjs` builds and source maps are not vendored.

Each tarball was fetched inside a `node:24-bookworm-slim` container (an
image build on Lem's own builder, the only network access) on 2026-12-08
(stage 1a's three, then stage 1b's three) and checked, before it was unpacked, against the version's published
`dist.integrity` (SHA-512) and `dist.shasum` (SHA-1) in the registry's
metadata and against the same values pinned in the fetch script; all
matched. The licence is each package's own `LICENSE` file (and its
`package.json` says `MIT`). `third_party/vendored.sha256` lists the file
hashes, and the licence-header gate holds the files to them.

| Package | Version | Source | Tarball SHA-256 | Licence |
|---|---|---|---|---|
| @xterm/xterm | 6.0.0 | `https://registry.npmjs.org/@xterm/xterm/-/xterm-6.0.0.tgz` (integrity `sha512-TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg==`, shasum `93637b0f2ee3a70718b5746a27c9c506af16745b`) | `908e66e04af6c8dc6b00dd3b54de088e2e81e5ed866284fd6c2fb3c2d1c7a3f6` | MIT |
| @xterm/addon-fit | 0.11.0 | `https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.11.0.tgz` (integrity `sha512-jYcgT6xtVYhnhgxh3QgYDnnNMYTcf8ElbxxFzX0IZo+vabQqSPAjC3c1wJrKB5E19VwQei89QCiZZP86DCPF7g==`, shasum `ba4778b69fcc9044a060c2176bbe077657d7b37e`) | `26003b4517a132b64e4ff228fd88a5fda3fff5e606c76093f6dcff772e9ecec0` | MIT |
| @xterm/addon-webgl | 0.19.0 | `https://registry.npmjs.org/@xterm/addon-webgl/-/addon-webgl-0.19.0.tgz` (integrity `sha512-b3fMOsyLVuCeNJWxolACEUED0vm7qC0cy4wRvf3oURSzDTYVQiGPhTnhWZwIHdvC48Y+oLhvYXnY4XDXPoJo6A==`, shasum `02533c3f7c0af3ac9a44bbb095cbd47d48e90c25`) | `b51c9ca08dfd1b35e1f1b833334497a9a8412110569b26e03cb6e1ab7341fb61` | MIT |
| @xterm/addon-search | 0.16.0 | `https://registry.npmjs.org/@xterm/addon-search/-/addon-search-0.16.0.tgz` (integrity `sha512-9OeuBFu0/uZJPu+9AHKY6g/w0Czyb/Ut0A5t79I4ULoU4IfU5BEpPFVGQxP4zTTMdfZEYkVIRYbHBX1xWwjeSA==`, shasum `ddadcbc6e556e45fc4b153f8a0efdf2aa1456b82`) | `e9d0795c72f4de749ed996ad7868f0738b44f37cee1e483be81977cefd7f4f81` | MIT |
| @xterm/addon-web-links | 0.12.0 | `https://registry.npmjs.org/@xterm/addon-web-links/-/addon-web-links-0.12.0.tgz` (integrity `sha512-4Smom3RPyVp7ZMYOYDoC/9eGJJJqYhnPLGGqJ6wOBfB8VxPViJNSKdgRYb8NpaM6YSelEKbA2SStD7lGyqaobw==`, shasum `bc34ae46f4c12012256d451ac2b9be791c0b6bfa`) | `bf463cfff1af4bb1903509830c62ed06bcd0589039f15ea5fba71d7bae5a86da` | MIT |
| @xterm/addon-unicode-graphemes | 0.4.0 | `https://registry.npmjs.org/@xterm/addon-unicode-graphemes/-/addon-unicode-graphemes-0.4.0.tgz` (integrity `sha512-9+/CqwbKcnlkJU4d3wIgO+wjsL8f6vyz+UwUWLu6nADQz8Gr8ONqGCJfdDjIdI+yYZLABQqQy47FzEM6AWELjw==`, shasum `cbefa308c9177dac0a5044f52dfbba35e8303832`) | `293ff2ccc3f8fb0297606f2a135e7649fb20bc6d99806f8615d3a19fbcf16fc6` | MIT |

| Vendored file (under `internal/control/web/vendor/`) | Package path | SHA-256 |
|---|---|---|
| `xterm-6.0.0/lib/xterm.js` | `lib/xterm.js` | `14903579ff54664cd72f8e8699e6961a6272c21863ec1c3b118cdc8af5d4a972` |
| `xterm-6.0.0/css/xterm.css` | `css/xterm.css` | `854a7c0fb70e8b1a083c16797ab827299fb18744f5ad34f227b48337e33293c6` |
| `xterm-6.0.0/LICENSE` | `LICENSE` | `b569f629d00f2626a8100df2a1798210535621e42164dfd426a6fe5aac7b0ccd` |
| `addon-fit-0.11.0/lib/addon-fit.js` | `lib/addon-fit.js` | `ba3ea256ce0620a0992a197d6c9baea64823fc93d8da07a9e366ca9943c18527` |
| `addon-fit-0.11.0/LICENSE` | `LICENSE` | `e256f01188af527e4d06d21d06fbf785ae9c50d4b328bf03cbe0ba7f0aa4228f` |
| `addon-webgl-0.19.0/lib/addon-webgl.js` | `lib/addon-webgl.js` | `b85f8d4b3e9756bebb757e3fe47134d70f03ea3d6b187624426d2e2b65dec06c` |
| `addon-webgl-0.19.0/LICENSE` | `LICENSE` | `21b975c39532001d431dc3b2c29fbff691d83f370833a66b54698bda290fde0e` |
| `addon-search-0.16.0/lib/addon-search.js` | `lib/addon-search.js` | `7bc1b8c7b3549411f6f6f779524c4ded6ca621fd80d64b40a70ae7c78aefbf55` |
| `addon-search-0.16.0/LICENSE` | `LICENSE` | `689ceb10716bd7a87a804c14951d7c2b818cbd60aab83d540902470ce3b13444` |
| `addon-web-links-0.12.0/lib/addon-web-links.js` | `lib/addon-web-links.js` | `b74864125ef3889753b94e61eb4dabb99b2a27f920f0c9a7bd53cbe6d10f032a` |
| `addon-web-links-0.12.0/LICENSE` | `LICENSE` | `689ceb10716bd7a87a804c14951d7c2b818cbd60aab83d540902470ce3b13444` |
| `addon-unicode-graphemes-0.4.0/lib/addon-unicode-graphemes.js` | `lib/addon-unicode-graphemes.js` | `8e7f926f4def5733a190b80cff5cbaa550404e143b0750962f7d756138203cb8` |
| `addon-unicode-graphemes-0.4.0/LICENSE` | `LICENSE` | `a26afeeba9ab0a19502a73df658d8fb09186d0906c81af6c04d334064971e81f` |

The `LICENSE` files are kept beside the code they cover (and served with
it). Their texts (xterm 6.0.0's and addon-fit 0.11.0's are, byte for byte,
those of 5.5.0 and 0.10.0, whose hashes are in the table above):

#### @xterm/xterm 6.0.0 (`vendor/xterm-6.0.0/LICENSE`)

```text
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

#### @xterm/addon-fit 0.11.0 (`vendor/addon-fit-0.11.0/LICENSE`)

```text
Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

#### @xterm/addon-webgl 0.19.0 (`vendor/addon-webgl-0.19.0/LICENSE`)

```text
Copyright (c) 2018, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

#### @xterm/addon-search 0.16.0 (`vendor/addon-search-0.16.0/LICENSE`)

```text
Copyright (c) 2017, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

#### @xterm/addon-web-links 0.12.0 (`vendor/addon-web-links-0.12.0/LICENSE`)

```text
Copyright (c) 2017, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

#### @xterm/addon-unicode-graphemes 0.4.0 (`vendor/addon-unicode-graphemes-0.4.0/LICENSE`)

```text
Copyright (c) 2023, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## 4. Dashboard typeface: Instrument Sans (redistributed)

The dashboard (`web/dashboard/`) bundles its UI typeface from the design system
(`web/design-system/`), so the page loads nothing from another origin. The files are the upstream project's own web
fonts, copied byte for byte from
[Instrument/instrument-sans](https://github.com/Instrument/instrument-sans)
at commit `7fa22308a3d0c94ee2b3cd537a1196b65db34a3e` (`fonts/webfonts/`), and
its `OFL.txt`; each file's git blob ID matched the upstream tree's. Fetched
on 2026-11-29. Licence: SIL Open Font License 1.1, Copyright 2022 The
Instrument Sans Project Authors. The licence text is kept beside the fonts
(`web/design-system/fonts/instrument-sans/OFL.txt`); the served font
files carry their copyright and licence notice in their own name table, as
upstream built them. Lem does not modify, rename or sell the fonts.
`third_party/vendored.sha256` lists the same file hashes.
The terminal frame serves byte-identical copies of the Regular and SemiBold
files, with `OFL.txt` beside them, from `internal/control/web/fonts/` for the
Agent view, since its page takes fonts from its own origin only.

| Vendored file (under `web/design-system/fonts/instrument-sans/`) | Upstream path | SHA-256 |
|---|---|---|
| `InstrumentSans-Regular.woff2` | `fonts/webfonts/InstrumentSans-Regular.woff2` | `f28af62faa9eec1e5482cf6e2a3e06bc865fa2fa6937bd56c14d2be23c9b4c46` |
| `InstrumentSans-Medium.woff2` | `fonts/webfonts/InstrumentSans-Medium.woff2` | `65d25fc111c40fd6b481d9db860af365730752228dfd8a246e79648d8a01f02a` |
| `InstrumentSans-SemiBold.woff2` | `fonts/webfonts/InstrumentSans-SemiBold.woff2` | `04235f235483213906d69cafb7a87ee197adaffacb081c8a7f809d00f9b353cd` |
| `OFL.txt` | `OFL.txt` | `9e27a72ed30eb49a08678f6a5d6ed98ec7ba5368f541637ee0683ec9134ef966` |

The Lem logo (drawn inline in `web/design-system/react/brand.tsx`) and
the files in `web/design-system/brand/` are Lem's own brand assets,
from the lem.gg website; they are not third-party material.
`apple-touch-icon.png` (the home-screen icon of the dashboard and of an own
tab) is lem.gg's, re-encoded as RGB with its alpha channel dropped: every
pixel was already opaque, so the picture is the same.

## 5. Dashboard icons: Phosphor (bundled)

The dashboard's icons are Phosphor's, as on lem.gg, from the npm package
below, installed from `web/pnpm-lock.yaml` (which pins its
integrity) and bundled into the dashboard's script at build time; nothing is
loaded from another origin. Only the icons the dashboard imports are bundled,
and of those only the bold and regular weights (`web/dashboard/vite.config.ts`).
The licence is the package's own `LICENSE` file (and its `package.json` says
`MIT`).

| Package | Version | Source | Licence |
|---|---|---|---|
| @phosphor-icons/react | 2.1.10 | `https://registry.npmjs.org/@phosphor-icons/react/-/react-2.1.10.tgz` (integrity `sha512-vt8Tvq8GLjheAZZYa+YG/pW7HDbov8El/MANW8pOAz4eGxrwhnbfrQZq0Cp4q8zBEu8NIhHdnr+r8thnfRSNYA==`) | MIT |

#### @phosphor-icons/react 2.1.10 (`LICENSE`)

```text
MIT License

Copyright (c) 2020 Phosphor Icons

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 6. libghostty-vt (a wasm module, embedded in the engine)

The engine keeps each terminal's screen and scrollback in
[libghostty-vt](https://github.com/ghostty-org/ghostty), the terminal
emulation library of Ghostty, as the `wasm32-freestanding` module its
project publishes with each release, run in pure Go by wazero (section 2). The
module is vendored byte for byte and embedded by the package
`internal/engine/resources/screen`: a `lem` binary that links that package
contains the module, and its release tarball carries the module's licence
and those of the code linked into it under `licenses/`, as
`libghostty-vt` and `libghostty-vt_<project>_<file>`
(`scripts/release/package.sh`). The terminal fidelity tests
(`internal/vtfidelity`) run the same file.

| File (under `internal/engine/resources/screen/wasm/`) | Upstream | SHA-256 |
|---|---|---|
| `ghostty-vt-1.0.2-small.wasm` | `https://release.files.ghostty.org/libghostty-vt/1.0.2/ghostty-vt-1.0.2-small.wasm` (release 1.0.2, tag `vt-1.0.2`) | `db63f0ed3525b5b562bdc80158bdca2bbdc1e978f8db5baf28d0db56b3fbdc2a` |
| `LICENSE` | `LICENSE` of `libghostty-vt-1.0.2.tar.gz` | `386211873e5b7a02f663ae4d7adf96285999f91608f8f9f31fecfd0f4095e6f1` |

Fetched in an image build (`docker/vt.Dockerfile`, the only network access)
on 2026-12-14. The release's `SHA256SUMS` carries a minisign signature
(`SHA256SUMS.minisig`); the build verifies it against the public key the
project publishes for its releases,
`RWQlAjJC23149WL2sEpT/l0QKy7hMIFhYdQOFy0Z7z7PbneUgvlsnYcV`, then holds the
module and the source tarball to the signed sums, and the module also to the
sum above. `scripts/vt-corpus.sh wasm` does all of that again and compares
the result with the vendored file; `third_party/vendored.sha256` lists both
files, and the package refuses to run a module with another sum.

Licence: MIT, Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors;
the text is the vendored `LICENSE`.

The module has other projects' code linked into it, and the repository
redistributes it, so their copyright notices and licence texts are vendored
beside it, under `internal/engine/resources/screen/wasm/licenses/`. The release's own
list, `deps/libghostty-vt-third-party.json` (vendored there too), names what
is linked:

| Project | Version | Licence | Copyright |
|---|---|---|---|
| highway | 1.2.0 | Apache-2.0 OR BSD-3-Clause | The Highway Project Authors |
| simdutf | 9.0.0 | Apache-2.0 OR MIT | 2021 The simdutf authors |
| translate_c | 2.0.0 | MIT | Zig contributors |
| uucode | 0.2.0 | MIT AND Unicode-3.0 | 2026 Jacob Sandlund; Unicode data © 1991-2023 Unicode, Inc.; UTF-8 decoder (MIT) © 2008-2009 Bjoern Hoehrmann |
| wuffs | 0.4.0-alpha.10 | Apache-2.0 OR MIT | 2023 The Wuffs Authors |

Every file but one is copied byte for byte from the release's two signed
tarballs (`libghostty-vt-1.0.2.tar.gz` and `libghostty-vt-1.0.2-deps.tar.gz`,
the package directories the list names), by the same image build, which stops
if the list names a linked project other than these five. uucode's
`LICENSE.md` (vendored as `uucode/LICENSE`, since its links lead nowhere here)
points to a `licenses/` directory that the tarball does not hold, for two
texts:

- The Unicode licence, for the Unicode data uucode carries.
  `uucode/LICENSE-UNICODE` is the Unicode License V3 text from the aro
  package of the same tarball (aro is used to build the library and is not
  linked).
- The licence of the UTF-8 decoder uucode carries (Bjoern Hoehrmann's, MIT).
  `uucode/LICENSE-UTF8-DECODER` is `licenses/LICENSE_Bjoern_Hoehrmann` of
  uucode's own repository, fetched by the same image build from
  `https://raw.githubusercontent.com/jacobsandlund/uucode/1fb73433bba5d93366c57f23ff2e9d7939746500/licenses/LICENSE_Bjoern_Hoehrmann`:
  the commit is the one the release's signed list gives for the package (the
  build stops if the list gives another), and the file is held to the sum
  below. No signature covers it.

| Vendored file (under `internal/engine/resources/screen/wasm/`) | From | SHA-256 |
|---|---|---|
| `licenses/highway/LICENSE` | highway package, `LICENSE` | `43070e2d4e532684de521b885f385d0841030efa2b1a20bafb76133a5e1379c1` |
| `licenses/highway/LICENSE-BSD3` | highway package, `LICENSE-BSD3` | `d25e82e26acd42ca3ccc9993622631163425b869b9e16284226d534cff6470f2` |
| `licenses/libghostty-vt-third-party.json` | source tarball, `deps/libghostty-vt-third-party.json` | `906597cbab60aa3bd433a203018e38dffbe8c665fff79cddaaaf447c78651970` |
| `licenses/simdutf/LICENSE-APACHE` | source tarball, `pkg/simdutf/vendor/LICENSE-APACHE` | `3d34610fc6b5e1b0bfe4e2f36171c2d62c28ef05cb8d704f5a0073be41a43b3d` |
| `licenses/simdutf/LICENSE-MIT` | source tarball, `pkg/simdutf/vendor/LICENSE-MIT` | `fc8dbc04e03ad4efc08a647ffe7f995b811a95bc04c0e85a56d5277c6593fa5f` |
| `licenses/translate_c/LICENSE` | translate_c package, `LICENSE` | `5c537d6853e005298a285d508cff9ac7192cea23576c840d485b2b586a7ff177` |
| `licenses/uucode/LICENSE` | uucode package, `LICENSE.md` | `312e901e142be2477b4ca859e9311f9e3f80d33372991759b7921c1893605f33` |
| `licenses/uucode/LICENSE-UNICODE` | aro package, `LICENSE-UNICODE` (see above) | `361d7912957842f2ce61c774b14afba41ae91df84882982e6f7e749e01c07c91` |
| `licenses/uucode/LICENSE-UTF8-DECODER` | uucode's repository at the pinned commit, `licenses/LICENSE_Bjoern_Hoehrmann` (see above) | `de219cece932aad5a817bf763393d8d149d378a15d2ad5320e3331eac07626dd` |
| `licenses/wuffs/LICENSE` | wuffs package, `LICENSE` | `f8ac2c75e7f629a87565c80d61ff9fe5aa15cdea0bda997d52a4dc13fdbd19cb` |
| `licenses/wuffs/LICENSE-APACHE` | wuffs package, `LICENSE-APACHE` | `0d542e0c8804e39aa7f37eb00da5a762149dc682d7829451287e11b938e94594` |
| `licenses/wuffs/LICENSE-MIT` | wuffs package, `LICENSE-MIT` | `bb811a4b485eac3caeb8bdc58bbafb355fbcb6116010a7ea9179e5c70b0bc878` |

The benchmark (`scripts/vt-bench.sh`) uses three more things in its own
image, none of them vendored or redistributed: the release's other published
module (`ghostty-vt-1.0.2.wasm`) and its source tarballs, held to the same
signed sums; Zig 0.17.1 (MIT), which builds the module without SIMD from that
source, its tarball held to a pinned SHA-256 and to the minisign signature
of the Zig project's key; and
[wasm2go](https://github.com/ncruces/wasm2go) v0.4.25 (MIT), held to the
checksum the Go checksum database gives that version.

## 7. Terminal colour themes

The terminal's themes (`web/dashboard/src/lib/term-themes.ts`) are colour values only: a
background, text, cursor and selection colour and a palette of 16 each. Lem Dark is xterm.js's
own colours (section 3), Lem Light is Lem's own. The others are their authors' published
colours, taken on 2026-12-17 from the sources below; each is under the licence named, whose
notice is reproduced here. Where the values came from the iTerm2-Color-Schemes collection (MIT,
Copyright (c) 2011 to Present Mark Badolato), the theme's own project is named as well. Lem
changed no value, but for Nord's selection, which is Nord's own `nord2` (#434c5e) rather than
the collection's, and Solarized's bright black, which is Solarized's own `base03`.

| Theme | Source of the values | Theme's project | Licence | Copyright notice |
|---|---|---|---|---|
| Catppuccin Latte, Catppuccin Mocha | `catppuccin/ghostty` (`themes/catppuccin-latte.conf`, `themes/catppuccin-mocha.conf`) | catppuccin/catppuccin | MIT | Copyright (c) 2021 Catppuccin |
| Dracula | iTerm2-Color-Schemes `ghostty/Dracula` | dracula/dracula-theme | MIT | Copyright (c) 2023 Dracula Theme |
| Gruvbox Dark | iTerm2-Color-Schemes `ghostty/Gruvbox Dark` | morhetz/gruvbox | MIT/X11, as its README states | its author, morhetz |
| Nord | iTerm2-Color-Schemes `ghostty/Nord` | nordtheme/nord | MIT | Copyright (c) 2016-present Sven Greb |
| One Dark | iTerm2-Color-Schemes `ghostty/Atom One Dark` | atom/one-dark-syntax | MIT | Copyright (c) 2016 GitHub Inc. |
| Rosé Pine | `rose-pine/ghostty` (`dist/rose-pine`) | rose-pine | MIT | Copyright (c) Rosé Pine |
| Solarized Dark, Solarized Light | iTerm2-Color-Schemes `ghostty/iTerm2 Solarized Dark` and `Light` | altercation/solarized | MIT | Copyright (c) 2011 Ethan Schoonover |
| Tokyo Night | `folke/tokyonight.nvim` (`extras/ghostty/tokyonight_night`) | folke/tokyonight.nvim | Apache-2.0 | its authors (the licence file carries no notice of its own) |

The MIT licence, as each of the projects above under it grants it:

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Tokyo Night's values are used under the Apache License 2.0
(https://www.apache.org/licenses/LICENSE-2.0).
