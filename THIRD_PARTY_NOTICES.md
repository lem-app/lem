# Third-party notices

Lem is licensed under the GNU Affero General Public License v3.0 or later
(see `LICENSE`). Parts of this repository are derived from third-party
software under other licences. This file records where each part came from,
at which commit, and under which licence.

## 1. BitBang (forked source)

The Go engine, the Go control plane and the browser runtime started as a fork
of BitBang (ADR-0001). Every file imported from BitBang **keeps its MIT
licence**. Upstream files carry no per-file licence headers, and Lem does not
add any to them; their origin is established by this file, the path mapping
in §1.2 and the per-file mapping printed by `scripts/fork-upstream.sh map`.
Later Lem changes to those files are recorded in
[`docs/fork/UPSTREAM.md`](docs/fork/UPSTREAM.md).

| Upstream repository | Commit | Licence | Copyright |
|---|---|---|---|
| [richlegrand/bitbang-cli](https://github.com/richlegrand/bitbang-cli) | `4d1610a5d68041298fe20431e04834974aaa0b84` (tag `0.5.4` + 2 commits) | MIT | Copyright (c) 2026 Rich LeGrand |
| [richlegrand/bitbang-server](https://github.com/richlegrand/bitbang-server) | `dbad2a72e5f661e756140c8d33cc77516e17b0e5` | MIT | Copyright (c) 2026 Rich LeGrand |

The licence texts are kept verbatim as
`third_party/bitbang/LICENSE.bitbang-cli` and
`third_party/bitbang/LICENSE.bitbang-server`, and reproduced in §1.3.

### 1.1 What was imported

266 files: 214 from bitbang-cli, 52 from bitbang-server. All Go source and
tests, the assets the Go code embeds or serves (including the browser runtime
in `internal/control/web/`), the CLI's Playwright end-to-end suite, and the
two LICENSE files.

Not imported: repository meta and docs (`README.md`, `SECURITY.md`, `CLI.md`,
`FAQ.md`, `implementation_notes.md`, `RESUME.md`, `go_port.md`,
`server_instructions.md`, `.github/`, `.gitignore`), release and install
tooling (`install.sh`, `run_tests.*`, `version.sh`), README images
(`assets/`), the server's `deploy/` (bitba.ng branding, deploy scripts) and
`spikes/`. The two upstream `go.mod`/`go.sum` pairs were merged into the
root `go.mod`/`go.sum` rather than copied.

### 1.2 Path mapping

| Upstream repository | Upstream path | Lem path |
|---|---|---|
| bitbang-cli | `cmd/bitbang/` | `cmd/lem/` |
| bitbang-cli | `cmd/bitbangbench/` | `cmd/bitbangbench/` |
| bitbang-cli | `internal/` | `internal/engine/` (`internal/agent/` until the rename of 2026-12-03, see UPSTREAM.md) |
| bitbang-cli | `tests/` | `tests/` |
| bitbang-cli | `LICENSE` | `third_party/bitbang/LICENSE.bitbang-cli` |
| bitbang-server | `bitbang-server/cmd/signaling/` | `cmd/lem-control/` |
| bitbang-server | `bitbang-server/cmd/plugingen/` | `cmd/plugingen/` |
| bitbang-server | `bitbang-server/cmd/bitbang-metrics-dump/` | `cmd/bitbang-metrics-dump/` (since removed, see UPSTREAM.md) |
| bitbang-server | `bitbang-server/internal/` | `internal/control/` |
| bitbang-server | `bitbang-server/web/` | `internal/control/web/` |
| bitbang-server | `LICENSE` | `third_party/bitbang/LICENSE.bitbang-server` |

Go import paths moved with the files: `github.com/richlegrand/bitbang-cli/internal/…`
became `github.com/lem-app/lem/internal/agent/…`, now `…/internal/engine/…`, and
`bitbang-server-go/internal/…` became `github.com/lem-app/lem/internal/control/…`.

`internal/control/web/favicon.png`, BitBang's logo (a trademark matter, not
a licence one), was removed with the rest of the upstream control-plane
surface (`docs/fork/UPSTREAM.md`, `fork: retire the upstream control-plane
surface`); so were most of the server's imported files. The files still
imported from bitbang-server are the browser runtime in
`internal/control/web/`.

### 1.3 Licence texts

#### bitbang-cli (`third_party/bitbang/LICENSE.bitbang-cli`)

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

#### bitbang-server (`third_party/bitbang/LICENSE.bitbang-server`)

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
| filippo.io/edwards25519 | v1.2.0 | BSD-3-Clause (added for `internal/protocol`: Ed25519 point decoding for the small-order and canonical-encoding checks ADR-0002 §5 requires) |
| github.com/aymanbagabas/go-pty | v0.2.3 | MIT |
| github.com/coreos/go-oidc/v3 | v3.21.0 | Apache-2.0 (added for `internal/cp/auth`: OIDC discovery, provider keys, id_token signature and standard claim checks; NOTICE in §2.1) |
| github.com/creack/pty | v1.1.24 | MIT |
| github.com/dustin/go-humanize | v1.0.1 | MIT |
| github.com/go-jose/go-jose/v4 | v4.1.4 | Apache-2.0; its `json` package is a fork of Go's `encoding/json`, BSD-3-Clause (required by go-oidc; no NOTICE file) |
| github.com/google/uuid | v1.6.0 | BSD-3-Clause |
| github.com/gorilla/websocket | v1.5.4-0.20240701034025-d67f41855da4 | BSD-2-Clause |
| github.com/pion/datachannel | v1.6.0 | MIT |
| github.com/pion/dtls/v3 | v3.1.4 | MIT |
| github.com/pion/ice/v4 | v4.2.5 | MIT |
| github.com/pion/interceptor | v0.1.44 | MIT |
| github.com/pion/logging | v0.2.4 | MIT |
| github.com/pion/mdns/v2 | v2.1.0 | MIT |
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
| github.com/u-root/u-root (pkg/termios) | v0.16.0 | BSD-3-Clause |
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

Compared with the P1-A spike's per-repo lists, the only change is that the
server code now links the CLI's versions of `gorilla/websocket` and
`golang.org/x/sys` (one module, higher version wins). Modules that are
required but not linked on linux/amd64 (for example `mattn/go-isatty`,
`ncruces/go-strftime`, test-only modules) are not listed; regenerate the
list for each release target when binaries are published.

## 3. Vendored browser libraries (redistributed)

*Integration (`integration/alpha-slice`): `internal/agent/shellweb`, and
with it the copy described in this section, was removed as unreachable
(docs/fork/UPSTREAM.md, "fork: prune the agent packages the host agent no
longer reaches"). The record of what was vendored, and how it was
checked, is kept below; the browser runtime's own copy of the same files
is listed separately.*

The terminal page (`internal/agent/shellweb/static/index.html`) loads
xterm.js from the engine itself, not from a CDN (ADR-0001 defect 7). The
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

The resource-origin terminal page (`internal/control/web/term.html`,
ADR-0003 §9.1), which the control plane serves on each terminal origin,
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

The dashboard (`web/dashboard/`) bundles its UI typeface, so the page loads
nothing from another origin. The files are the upstream project's own web
fonts, copied byte for byte from
[Instrument/instrument-sans](https://github.com/Instrument/instrument-sans)
at commit `7fa22308a3d0c94ee2b3cd537a1196b65db34a3e` (`fonts/webfonts/`), and
its `OFL.txt`; each file's git blob ID matched the upstream tree's. Fetched
on 2026-11-29. Licence: SIL Open Font License 1.1, Copyright 2022 The
Instrument Sans Project Authors. The licence text is kept beside the fonts
(`web/dashboard/src/assets/fonts/instrument-sans/OFL.txt`); the served font
files carry their copyright and licence notice in their own name table, as
upstream built them. Lem does not modify, rename or sell the fonts.
`third_party/vendored.sha256` lists the same file hashes.

| Vendored file (under `web/dashboard/src/assets/fonts/instrument-sans/`) | Upstream path | SHA-256 |
|---|---|---|
| `InstrumentSans-Regular.woff2` | `fonts/webfonts/InstrumentSans-Regular.woff2` | `f28af62faa9eec1e5482cf6e2a3e06bc865fa2fa6937bd56c14d2be23c9b4c46` |
| `InstrumentSans-Medium.woff2` | `fonts/webfonts/InstrumentSans-Medium.woff2` | `65d25fc111c40fd6b481d9db860af365730752228dfd8a246e79648d8a01f02a` |
| `InstrumentSans-SemiBold.woff2` | `fonts/webfonts/InstrumentSans-SemiBold.woff2` | `04235f235483213906d69cafb7a87ee197adaffacb081c8a7f809d00f9b353cd` |
| `OFL.txt` | `OFL.txt` | `9e27a72ed30eb49a08678f6a5d6ed98ec7ba5368f541637ee0683ec9134ef966` |

The Lem logo (drawn inline in `web/dashboard/src/components/brand.tsx`) and
the icons in `web/dashboard/src/assets/brand/` are Lem's own brand assets,
from the lem.gg website; they are not third-party material.
`apple-touch-icon.png` (the home-screen icon of the dashboard and of an own
tab) is lem.gg's, re-encoded as RGB with its alpha channel dropped: every
pixel was already opaque, so the picture is the same.

## 5. Dashboard icons: Phosphor (bundled)

The dashboard's icons are Phosphor's, as on lem.gg, from the npm package
below, installed from `web/dashboard/pnpm-lock.yaml` (which pins its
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
