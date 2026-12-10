// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// SPIKE (panes step 3 design screenshots, never merged): while preview is on
// (test API /preview?on=1), a terminal opens on a realistic screen and an
// app's root page looks like a real app, so screenshots show the chrome
// around believable content.

package main

import (
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
)

var preview atomic.Bool

func previewAPI(w http.ResponseWriter, r *http.Request) {
	preview.Store(r.URL.Query().Get("on") == "1")
	w.WriteHeader(http.StatusNoContent)
}

const (
	dim   = "\x1b[2m"
	green = "\x1b[32m"
	cyan  = "\x1b[36m"
	yel   = "\x1b[33m"
	red   = "\x1b[31m"
	bold  = "\x1b[1m"
	off   = "\x1b[0m"
)

func prompt(host, dir string) string {
	return green + "ops@" + host + off + ":" + cyan + dir + off + "$ "
}

// previewTerm is the screen a terminal opens on, by resource.
func previewTerm(res string) string {
	var b strings.Builder
	switch {
	case strings.HasSuffix(res, "TA"):
		b.WriteString(prompt("nas", "~/srv/api") + "docker compose logs -f --tail 24 api\r\n")
		lines := []struct{ lvl, msg string }{
			{"INFO", "GET /v1/items 200 12ms"},
			{"INFO", "GET /v1/items/8812 200 4ms"},
			{"INFO", "POST /v1/upload 201 188ms size=2.4MB"},
			{"WARN", "slow query: SELECT * FROM items WHERE owner=$1 (412ms)"},
			{"INFO", "GET /healthz 200 1ms"},
			{"INFO", "GET /v1/items?page=2 200 9ms"},
			{"INFO", "cache hit ratio 0.94 (5m)"},
			{"INFO", "POST /v1/items 201 22ms"},
			{"ERROR", "thumbnail worker: context deadline exceeded (job 51f2)"},
			{"INFO", "thumbnail worker: retry 1/3 job 51f2"},
			{"INFO", "thumbnail worker: done job 51f2 in 1.8s"},
			{"INFO", "GET /v1/items/8813 200 3ms"},
			{"INFO", "GET /healthz 200 1ms"},
			{"INFO", "DELETE /v1/items/7720 204 6ms"},
			{"INFO", "GET /v1/search?q=invoice 200 31ms"},
			{"INFO", "GET /v1/items 200 11ms"},
		}
		for i, l := range lines {
			c := green
			if l.lvl == "WARN" {
				c = yel
			} else if l.lvl == "ERROR" {
				c = red
			}
			fmt.Fprintf(&b, "%sapi-1  | 2026-12-09T14:%02d:%02dZ%s %s%-5s%s %s\r\n", dim, 12+i/6, (i*7)%60, off, c, l.lvl, off, l.msg)
		}
	case strings.HasSuffix(res, "TB"):
		b.WriteString(prompt("buildbox", "~/src/lem") + "make test\r\n")
		pkgs := []struct {
			name string
			t    string
		}{
			{"internal/cp/workspace", "0.412s"}, {"internal/cp/share", "1.208s"}, {"internal/engine/term", "2.871s"},
			{"internal/engine/relay", "0.933s"}, {"internal/protocol/wire", "0.118s"}, {"internal/protocol/permit", "0.207s"},
			{"internal/engine/update", "0.664s"}, {"internal/cp/auth", "1.540s"},
		}
		b.WriteString(dim + "go vet ./..." + off + "\r\n")
		b.WriteString(dim + "go test -race ./..." + off + "\r\n")
		for _, p := range pkgs {
			fmt.Fprintf(&b, "%sok%s  \tgithub.com/acme/lem/%s\t%s\r\n", green, off, p.name, p.t)
		}
		b.WriteString(bold + green + "PASS" + off + " 8 packages, 412 tests, 14.2s\r\n")
		b.WriteString(prompt("buildbox", "~/src/lem") + "git log --oneline -4\r\n")
		for _, c := range []string{
			yel + "9f3c2e1" + off + " workspaces: the strip and its menu",
			yel + "41ab07d" + off + " relay: hold allocations per share",
			yel + "c0d9e55" + off + " engine: report disk and load",
			yel + "7712b3a" + off + " cp: cap workspace bodies at 32 KiB",
		} {
			b.WriteString(c + "\r\n")
		}
		b.WriteString(prompt("buildbox", "~/src/lem"))
		return b.String()
	default:
		b.WriteString(prompt("nas", "~") + "uptime\r\n 14:15:02 up 41 days,  3:12,  1 user,  load average: 0.41, 0.38, 0.30\r\n")
	}
	b.WriteString(prompt("nas", "~/srv/api"))
	return b.String()
}

const appStyle = `<style>
*{box-sizing:border-box}body{margin:0;font:14px/1.4 system-ui,sans-serif;background:#f6f7f9;color:#1d2330}
header{display:flex;align-items:center;gap:12px;padding:12px 18px;background:#fff;border-bottom:1px solid #e3e6eb}
header b{font-size:15px}header span{color:#6b7280;font-size:12px}
main{padding:16px;display:grid;gap:12px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px}
.card{background:#fff;border:1px solid #e3e6eb;border-radius:10px;padding:12px 14px}
.card small{color:#6b7280;display:block}.card strong{font-size:22px}
.bars{display:flex;align-items:flex-end;gap:5px;height:120px}
.bars i{flex:1;background:#6d8cf5;border-radius:3px 3px 0 0}
table{width:100%;border-collapse:collapse}td{padding:6px 4px;border-top:1px solid #eef0f3}
.ok{color:#16a34a}.warn{color:#d97706}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:10px}
.tile{aspect-ratio:1;border-radius:8px}
</style>`

// previewApp is an app's root page, by app.
func previewApp(app string) string {
	if strings.HasSuffix(app, "A3") {
		colors := []string{"#f2b880", "#8fb8de", "#a3c4a8", "#d9a5b3", "#c7b8ea", "#f4d58d", "#9ad1d4", "#e8a87c", "#b5c99a", "#c9ada7", "#7fa7c9", "#e2c391"}
		var t strings.Builder
		for i, c := range colors {
			fmt.Fprintf(&t, `<div><div class=tile style="background:%s"></div><small>%s</small></div>`, c, []string{"Lisbon", "Garden", "Snow day", "Birthday", "Studio", "Beach", "Harbour", "Autumn", "Hike", "Family", "River", "Desert"}[i])
		}
		return "<!doctype html><title>Photos</title>" + appStyle +
			`<header><b>Photos</b><span>12 albums · 3,481 items</span></header><main><div class=grid>` + t.String() + `</div></main>`
	}
	if strings.HasSuffix(app, "A2") {
		var li strings.Builder
		for _, n := range []string{"Renew the TLS cert on the router (expires Jan 4)", "Move backups to the new disk", "Check thumbnailer retries after the deploy", "Update the engine on buildbox", "Order a spare SSD"} {
			fmt.Fprintf(&li, "<tr><td>☐</td><td>%s</td></tr>", n)
		}
		return "<!doctype html><title>Notes</title>" + appStyle +
			`<header><b>Notes</b><span>ops checklist</span></header><main><div class=card><table>` + li.String() + `</table></div></main>`
	}
	var bars strings.Builder
	for _, h := range []int{40, 52, 48, 61, 70, 66, 58, 74, 81, 77, 69, 88, 92, 84, 71, 63, 59, 66, 72, 79, 85, 90, 76, 68} {
		fmt.Fprintf(&bars, `<i style="height:%d%%"></i>`, h)
	}
	return "<!doctype html><title>Metrics</title>" + appStyle +
		`<header><b>Metrics</b><span>nas · last 24 hours</span></header><main>` +
		`<div class=cards><div class=card><small>CPU</small><strong>23%</strong></div>` +
		`<div class=card><small>Memory</small><strong>5.1 GB</strong></div>` +
		`<div class=card><small>Disk</small><strong>61%</strong></div>` +
		`<div class=card><small>Requests</small><strong>48k</strong></div></div>` +
		`<div class=card><small>Requests per hour</small><div class=bars>` + bars.String() + `</div></div>` +
		`<div class=card><small>Services</small><table>` +
		`<tr><td>api</td><td class=ok>healthy</td><td>12 ms</td></tr>` +
		`<tr><td>postgres</td><td class=ok>healthy</td><td>3 ms</td></tr>` +
		`<tr><td>thumbnailer</td><td class=warn>retrying</td><td>1.8 s</td></tr>` +
		`<tr><td>backup</td><td class=ok>done 03:00</td><td>—</td></tr></table></div></main>`
}
