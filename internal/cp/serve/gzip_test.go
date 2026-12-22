// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package serve_test

import (
	"compress/gzip"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/cp/cptest"
)

func TestStaticFilesAreSentCompressed(t *testing.T) {
	rt, dash := t.TempDir(), t.TempDir()
	long := strings.Repeat("// a line of a file worth compressing\n", 200)
	page := "<!doctype html>" + strings.Repeat("<p>a page is not compressed, however long</p>", 200)
	write(t, rt, map[string]string{"label-start.html": page, "term.html": page, "clear.html": page, "machine.html": page,
		"lem-config.js": "export const CP_ORIGIN='__LEM_PUBLIC_ORIGIN__';", "label-sw.js": "// worker",
		"term.js": long, "keybar.js": "// short"})
	write(t, dash, map[string]string{"index.html": page, "assets/app-1a2b3c.js": long})
	h := cptest.New(t, func(s *cptest.Setup) { s.Config.RuntimeDir, s.Config.DashboardDir = rt, dash })
	_, term := labelHosts(t)
	dashboard := cptest.Host

	for _, c := range []struct {
		name, host, path, accept string
		packed                   bool
		want                     string
	}{
		{"a runtime file", term, "/__bitbang__/term.js", "gzip, deflate, br", true, long},
		{"to a browser that takes none", term, "/__bitbang__/term.js", "identity", false, long},
		{"to one that refuses it", term, "/__bitbang__/term.js", "br, gzip;q=0", false, long},
		{"a file too short to gain", term, "/__bitbang__/keybar.js", "gzip", false, "// short"},
		{"the dashboard's script", dashboard, "/assets/app-1a2b3c.js", "gzip", true, long},
		{"the same, plain", dashboard, "/assets/app-1a2b3c.js", "identity", false, long},
		{"the dashboard's page", dashboard, "/", "gzip", false, page},
		{"the terminal's page", term, "/__bb/term", "gzip", false, page},
	} {
		t.Run(c.name, func(t *testing.T) {
			hdr := http.Header{"Accept-Encoding": {c.accept}}
			for k, v := range iframe {
				hdr[k] = v
			}
			g := get(t, h, c.host, c.path, hdr)
			body := g.body
			if enc := g.h.Get("Content-Encoding"); (enc == "gzip") != c.packed || enc != "" && enc != "gzip" {
				t.Fatalf("status %d, Content-Encoding %q; compressed should be %v", g.status, enc, c.packed)
			}
			if c.packed {
				z, err := gzip.NewReader(strings.NewReader(body))
				if err != nil {
					t.Fatal(err)
				}
				b, err := io.ReadAll(z)
				if err != nil {
					t.Fatal(err)
				}
				if len(body) >= len(b) {
					t.Errorf("%d bytes are sent for %d", len(body), len(b))
				}
				body = string(b)
			}
			if g.status != http.StatusOK || body != c.want {
				t.Errorf("status %d, %d bytes; want the file's %d", g.status, len(body), len(c.want))
			}
			if c.want == long && g.h.Get("Vary") != "Accept-Encoding" {
				t.Errorf("Vary is %q: a cache between would give one browser another's", g.h.Get("Vary"))
			}
		})
	}

	// Each form has a validator of its own, and is good for that form alone.
	tag := func(accept, match string) got {
		hdr := http.Header{"Accept-Encoding": {accept}}
		if match != "" {
			hdr["If-None-Match"] = []string{match}
		}
		return get(t, h, term, "/__bitbang__/term.js", hdr)
	}
	plain, packed := tag("identity", "").h.Get("ETag"), tag("gzip", "").h.Get("ETag")
	if plain == "" || plain == packed {
		t.Fatalf("validators %q and %q", plain, packed)
	}
	if g := tag("gzip", packed); g.status != http.StatusNotModified {
		t.Errorf("the compressed file a browser has: status %d", g.status)
	}
	if g := tag("gzip", plain); g.status != http.StatusOK {
		t.Errorf("the plain file's validator for the compressed one: status %d", g.status)
	}
}

// term.js asks for all the renderer's files at once; one missing from its list costs each opening
// of a terminal a trip to the server more, and nothing else would tell.
func TestTheRenderersFilesAreAllAskedForAtOnce(t *testing.T) {
	const dir = "../../control/web"
	imports := regexp.MustCompile(`(?m)from '(\./[a-z0-9-]+\.js)'`)
	term, err := os.ReadFile(filepath.Join(dir, "term.js"))
	if err != nil {
		t.Fatal(err)
	}
	_, list, _ := strings.Cut(string(term), "export const ROWS_FILES = [")
	list, _, _ = strings.Cut(list, "]")
	seen := map[string]bool{}
	var walk func(string)
	walk = func(f string) {
		b, err := os.ReadFile(filepath.Join(dir, f))
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range imports.FindAllStringSubmatch(string(b), -1) {
			if !seen[m[1]] {
				seen[m[1]] = true
				walk(m[1])
			}
		}
	}
	walk("./term-rows.js")
	if len(seen) == 0 {
		t.Fatal("term-rows.js imports nothing: this test reads it wrongly")
	}
	loaded := imports.FindAllString(string(term), -1)
	for f := range seen {
		if !strings.Contains(list, "'"+f+"'") && !strings.Contains(strings.Join(loaded, " "), "'"+f+"'") {
			t.Errorf("%s is not in term.js's ROWS_FILES", f)
		}
	}
	for _, f := range regexp.MustCompile(`'(\./[^']+)'`).FindAllStringSubmatch(list, -1) {
		if !seen[f[1]] {
			t.Errorf("ROWS_FILES has %s, which the renderer does not import", f[1])
		}
	}
}
