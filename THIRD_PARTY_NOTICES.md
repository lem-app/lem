# Third-party notices

Lem is licensed under the GNU Affero General Public License v3.0 or later
(see `LICENSE`). Parts of this repository are derived from third-party
software under other licences. This file records where each part came from,
at which commit, and under which licence.

## 1. BitBang (forked source)

The Go agent, the Go control plane and the browser runtime started as a fork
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
| bitbang-cli | `internal/` | `internal/agent/` |
| bitbang-cli | `tests/` | `tests/` |
| bitbang-cli | `LICENSE` | `third_party/bitbang/LICENSE.bitbang-cli` |
| bitbang-server | `bitbang-server/cmd/signaling/` | `cmd/lem-control/` |
| bitbang-server | `bitbang-server/cmd/plugingen/` | `cmd/plugingen/` |
| bitbang-server | `bitbang-server/cmd/bitbang-metrics-dump/` | `cmd/bitbang-metrics-dump/` (since removed, see UPSTREAM.md) |
| bitbang-server | `bitbang-server/internal/` | `internal/control/` |
| bitbang-server | `bitbang-server/web/` | `internal/control/web/` |
| bitbang-server | `LICENSE` | `third_party/bitbang/LICENSE.bitbang-server` |

Go import paths moved with the files: `github.com/richlegrand/bitbang-cli/internal/…`
became `github.com/lem-app/lem/internal/agent/…`, and
`bitbang-server-go/internal/…` became `github.com/lem-app/lem/internal/control/…`.

`internal/control/web/favicon.png` is BitBang's logo. It is kept verbatim
for now because the server code and its tests reference it; it is a
trademark matter, not a licence one, and must be replaced before Lem ships
the control plane.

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
omitted. Every entry is MIT, BSD-2-Clause or BSD-3-Clause; none is copyleft
or restricts commercial use.

| Module | Version | Licence |
|---|---|---|
| filippo.io/edwards25519 | v1.2.0 | BSD-3-Clause (added for `internal/protocol`: Ed25519 point decoding for the small-order and canonical-encoding checks ADR-0002 §5 requires) |
| github.com/aymanbagabas/go-pty | v0.2.3 | MIT |
| github.com/creack/pty | v1.1.24 | MIT |
| github.com/dustin/go-humanize | v1.0.1 | MIT |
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
| golang.org/x/net | v0.57.0 | BSD-3-Clause |
| golang.org/x/sys (unix) | v0.47.0 | BSD-3-Clause |
| golang.org/x/term | v0.45.0 | BSD-3-Clause |
| golang.org/x/time (rate) | v0.14.0 | BSD-3-Clause |
| modernc.org/libc | v1.72.3 | MIT (contains code derived from musl, MIT) |
| modernc.org/mathutil | v1.7.1 | BSD-3-Clause (go-licenses reported Unknown; read from its LICENSE) |
| modernc.org/memory | v1.11.0 | BSD-3-Clause |
| modernc.org/sqlite | v1.52.0 | BSD-3-Clause |

Compared with the P1-A spike's per-repo lists, the only change is that the
server code now links the CLI's versions of `gorilla/websocket` and
`golang.org/x/sys` (one module, higher version wins). Modules that are
required but not linked on linux/amd64 (for example `mattn/go-isatty`,
`ncruces/go-strftime`, test-only modules) are not listed; regenerate the
list for each release target when binaries are published.

## 3. Browser libraries loaded at runtime (not redistributed)

The imported browser pages load these from cdn.jsdelivr.net; no copy is in
this repository. ADR-0001 requires xterm.js to be vendored; its notice then
becomes a redistributed component and must be listed with its licence text.

| Library | Version | Licence | Loaded by |
|---|---|---|---|
| @xterm/xterm | 5.5.0 | MIT | `internal/agent/shellweb/static/index.html` |
| @xterm/addon-fit | 0.10.0 | MIT | `internal/agent/shellweb/static/index.html` |
| eruda | 3.4.3 | MIT | `internal/control/web/bootstrap.html`, `internal/control/web/label-sw.js` (debug flag only) |
